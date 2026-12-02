import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

// load lib/Socket/<file> with its base socket swapped for a stub that answers every query with `result`
async function loadSocket(file, baseFile, baseName, result) {
    const ev = Object.assign(new EventEmitter(), { createBufferedFunction: fn => fn });
    const updates = [];
    ev.on('groups.update', update => updates.push(update));
    const url = new URL(`../lib/Socket/${file}`, import.meta.url);
    const module = new vm.SourceTextModule(await readFile(url, 'utf8'), { identifier: url.href });
    await module.link(async specifier => {
        const exports = specifier === baseFile
            ? { [baseName]: () => ({
                ev, ws: new EventEmitter(), query: async () => result,
                signalRepository: { lidMapping: { storeLIDPNMappings: async () => { } } }
            }) }
            : await import(specifier.startsWith('.') ? new URL(specifier, url) : specifier);
        return new vm.SyntheticModule(Object.keys(exports), function () {
            for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
        });
    });
    await module.evaluate();
    return { namespace: module.namespace, updates };
}

const resultWith = (container, child, ids) => ({
    tag: 'iq',
    attrs: {},
    content: [{
        tag: container,
        attrs: {},
        content: ids.map(id => ({ tag: child, attrs: { id, subject: 'test', creation: '1' }, content: [] }))
    }]
});

for (const [file, baseFile, baseName, make, fetchAll, container, child] of [
    ['groups.js', './chats.js', 'makeChatsSocket', 'makeGroupsSocket', 'groupFetchAllParticipating', 'groups', 'group'],
    ['communities.js', './business.js', 'makeBusinessSocket', 'makeCommunitiesSocket', 'communityFetchAllParticipating', 'communities', 'community']
]) {
    test(`${fetchAll} emits no groups.update when the account is in no group`, async () => {
        const { namespace, updates } = await loadSocket(file, baseFile, baseName, resultWith(container, child, []));
        assert.deepEqual(await namespace[make]({})[fetchAll](), {});
        assert.equal(updates.length, 0);
    });

    test(`${fetchAll} emits one groups.update carrying the only group`, async () => {
        const { namespace, updates } = await loadSocket(file, baseFile, baseName, resultWith(container, child, ['123']));
        const data = await namespace[make]({})[fetchAll]();
        assert.equal(updates.length, 1);
        assert.equal(updates[0].length, 1);
        assert.equal(updates[0][0].id, '123@g.us');
        assert.deepEqual(updates[0], Object.values(data));
    });
}
