import { assert } from 'chai';
import ReaderWriterPotree from 'osgPlugins/ReaderWriterPotree';
import BoundingBox from 'osg/BoundingBox';
import notify from 'osg/notify';
import { setRequestTransform } from 'osgDB/requestFile';
import { vec3 } from 'osg/glMatrix';

// Hierarchy entries are (uint8 child mask, uint32 point count), breadth first
var hrcBuffer = function(masks) {
    var view = new DataView(new ArrayBuffer(masks.length * 5));
    masks.forEach(function(mask, i) {
        view.setUint8(i * 5, mask);
        view.setUint32(i * 5 + 1, 100, true);
    });
    return view.buffer;
};

// A cloud with hierarchyStepSize 2: the root file holds levels 0-2, and each of the 64 level 2
// nodes has a sub file with one child at level 3
var addCloudFiles = function(files, databasePath, missingSubFiles) {
    var rootMasks = [0xff];
    var i;
    for (i = 0; i < 8; i++) rootMasks.push(0xff);
    for (i = 0; i < 64; i++) rootMasks.push(0x01);
    files[databasePath + 'r/r.hrc'] = hrcBuffer(rootMasks);
    for (var a = 0; a < 8; a++) {
        for (var b = 0; b < 8; b++) {
            var name = 'r' + a + b;
            if (missingSubFiles && missingSubFiles.indexOf(name) !== -1) continue;
            files[databasePath + 'r/' + a + b + '/' + name + '.hrc'] = hrcBuffer([0x01, 0x00]);
        }
    }
};

// Serves files from memory a little later, recording how many requests are open at once
var installFakeXhr = function(files) {
    var stats = { active: 0, maxActive: 0, requests: 0 };
    var FakeXhr = function() {
        this._listeners = {};
        this.response = undefined;
        this.responseType = '';
    };
    FakeXhr.prototype = {
        open: function(method, url) {
            this._url = url;
        },
        addEventListener: function(type, callback) {
            this._listeners[type] = callback;
        },
        setRequestHeader: function() {},
        send: function() {
            var self = this;
            stats.requests++;
            stats.active++;
            stats.maxActive = Math.max(stats.maxActive, stats.active);
            setTimeout(function() {
                stats.active--;
                var file = files[self._url];
                if (file === undefined) {
                    self._listeners.error({ type: 'error' });
                } else {
                    self.response = file;
                    self._listeners.load();
                }
            }, 1);
        }
    };
    var previous = global.XMLHttpRequest;
    global.XMLHttpRequest = FakeXhr;
    stats.restore = function() {
        global.XMLHttpRequest = previous;
    };
    return stats;
};

var createState = function(reader, databasePath) {
    var state = reader._getState(databasePath);
    state.pco.hierarchyStepSize = 2;
    var boundingBox = new BoundingBox();
    boundingBox.expandByVec3(vec3.fromValues(0, 0, 0));
    boundingBox.expandByVec3(vec3.fromValues(8, 8, 8));
    state.pco.boundingBox = boundingBox;
    return state;
};

var countLevel = function(nodes, level) {
    return Object.keys(nodes).filter(function(name) {
        return nodes[name] && nodes[name].level === level;
    }).length;
};

export default function() {
    test('ReaderWriterPotree limits concurrent hierarchy requests over many clouds', function() {
        var files = {};
        var reader = new ReaderWriterPotree();
        var states = [];
        for (var i = 0; i < 6; i++) {
            var databasePath = 'http://host/cloud' + i + '/data/';
            addCloudFiles(files, databasePath);
            states.push(createState(reader, databasePath));
        }
        var stats = installFakeXhr(files);
        return Promise.all(
            states.map(function(state) {
                return reader.readHierarchyFile(state);
            })
        ).then(
            function(nodesPerCloud) {
                stats.restore();
                assert.equal(stats.requests, 6 * 65, 'every hierarchy file is requested');
                assert.isAtMost(stats.maxActive, 8, 'requests in flight');
                nodesPerCloud.forEach(function(nodes) {
                    assert.equal(countLevel(nodes, 2), 64);
                    assert.equal(countLevel(nodes, 3), 64, 'nodes from the sub files');
                });
            },
            function(err) {
                stats.restore();
                throw err;
            }
        );
    });

    test('ReaderWriterPotree skips a failed sub hierarchy file and keeps the rest', function() {
        var files = {};
        var reader = new ReaderWriterPotree();
        var databasePath = 'http://host/partial/data/';
        addCloudFiles(files, databasePath, ['r00', 'r37']);
        var state = createState(reader, databasePath);
        var stats = installFakeXhr(files);
        var warnings = [];
        var warn = notify.warn;
        notify.warn = function(message) {
            warnings.push(message);
        };
        var restore = function() {
            stats.restore();
            notify.warn = warn;
        };
        return reader.readHierarchyFile(state).then(
            function(nodes) {
                restore();
                assert.equal(countLevel(nodes, 3), 62);
                assert.isUndefined(nodes.r000);
                assert.isDefined(nodes.r010);
                assert.equal(warnings.length, 2);
                assert.include(warnings[0], 'r00.hrc');
            },
            function(err) {
                restore();
                throw err;
            }
        );
    });

    test('ReaderWriterPotree rejects when the root hierarchy file fails', function() {
        var reader = new ReaderWriterPotree();
        var state = createState(reader, 'http://host/missing/data/');
        var stats = installFakeXhr({});
        return reader.readHierarchyFile(state).then(
            function() {
                stats.restore();
                assert.fail('expected a rejection');
            },
            function(err) {
                stats.restore();
                assert.equal(err.type, 'error');
            }
        );
    });
    test('ReaderWriterPotree releases request slots when requestFile throws', function() {
        var files = {};
        var reader = new ReaderWriterPotree();
        var paths = ['http://host/throwsub/data/', 'http://host/throwroot/data/', 'http://host/after/data/'];
        paths.forEach(function(databasePath) {
            addCloudFiles(files, databasePath);
        });
        // More throwing requests than there are slots
        var throwing = [paths[1] + 'r/r.hrc'];
        for (var i = 0; i < 10; i++) throwing.push(paths[0] + 'r/0' + i % 8 + '/r0' + i % 8 + '.hrc');
        throwing.push(paths[0] + 'r/10/r10.hrc', paths[0] + 'r/11/r11.hrc');
        var stats = installFakeXhr(files);
        var warn = notify.warn;
        notify.warn = function() {};
        setRequestTransform(function(url) {
            if (throwing.indexOf(url) !== -1) throw new Error('transform failed');
            return undefined;
        });
        var restore = function() {
            stats.restore();
            notify.warn = warn;
            setRequestTransform(null);
        };
        var outcomes = paths.map(function(databasePath) {
            return reader.readHierarchyFile(createState(reader, databasePath)).then(
                function(nodes) {
                    return countLevel(nodes, 3);
                },
                function(err) {
                    return err.message;
                }
            );
        });
        return Promise.all(outcomes).then(
            function(results) {
                restore();
                assert.equal(results[0], 54, 'sub files that threw are left out');
                assert.equal(results[1], 'transform failed');
                assert.equal(results[2], 64, 'a later cloud still loads');
                assert.equal(stats.active, 0);
            },
            function(err) {
                restore();
                throw err;
            }
        );
    });
}
