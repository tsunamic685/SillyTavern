import { describe, expect, test } from '@jest/globals';
import { CHARACTER_FILTER_STATES, CHARACTER_FILTER_TYPES, dropLastCharacterFilterGroup, evaluateCharacterFilter, isCharacterFilterExcluding, migrateCharacterFilter, setLegacyCharacterFilterExclude, setLegacyCharacterFilterItems } from '../public/scripts/world-info-character-filter.js';

const { ONE_OF, REQUIRED, EXCLUDED } = CHARACTER_FILTER_STATES;
const { CHARACTER, TAG, PERSONA } = CHARACTER_FILTER_TYPES;
const item = (type, name, state) => ({ type, name, state });

describe('migrateCharacterFilter', () => {
    test('legacy include list of names keeps "any of these characters"', () => {
        const entry = { uid: 1, characterFilter: { isExclude: false, names: ['Alice', 'Bob'], tags: [] } };
        migrateCharacterFilter(entry);
        expect(entry.characterFilter).toEqual([item(CHARACTER, 'Alice', ONE_OF), item(CHARACTER, 'Bob', ONE_OF)]);
    });

    test('legacy exclude list turns every name and tag into an excluded item', () => {
        const entry = { uid: 2, characterFilter: { isExclude: true, names: ['Alice'], tags: ['t1'] } };
        migrateCharacterFilter(entry);
        expect(entry.characterFilter).toEqual([item(CHARACTER, 'Alice', EXCLUDED), item(TAG, 't1', EXCLUDED)]);
    });

    test('legacy names plus tags keep the AND between the two groups', () => {
        const entry = { uid: 3, characterFilter: { isExclude: false, names: ['Alice', 'Bob'], tags: ['t1'] } };
        migrateCharacterFilter(entry);
        expect(entry.characterFilter).toEqual([item(CHARACTER, 'Alice', ONE_OF), item(CHARACTER, 'Bob', ONE_OF), item(TAG, 't1', REQUIRED)]);
        // Same result as the old filter for a matching name with and without the tag
        expect(evaluateCharacterFilter(entry.characterFilter, { character: 'Bob', tags: ['t1'] }).pass).toBe(true);
        expect(evaluateCharacterFilter(entry.characterFilter, { character: 'Bob', tags: [] }).pass).toBe(false);
        expect(evaluateCharacterFilter(entry.characterFilter, { character: 'Carol', tags: ['t1'] }).pass).toBe(false);
    });

    test('legacy names plus tags need one of the names and one of the tags, however many there are', () => {
        for (const names of [['Alice'], ['Alice', 'Bob']]) {
            for (const tags of [['t1'], ['t1', 't2']]) {
                const entry = { uid: 7, characterFilter: { isExclude: false, names, tags } };
                migrateCharacterFilter(entry);
                for (const character of ['Alice', 'Bob', 'Carol']) {
                    for (const currentTags of [[], ['t1'], ['t2'], ['t1', 't2'], ['t3']]) {
                        const pass = names.includes(character) && tags.some(tag => currentTags.includes(tag));
                        const result = evaluateCharacterFilter(entry.characterFilter, { character, tags: currentTags });
                        expect({ names, tags, character, currentTags, pass: result.pass }).toEqual({ names, tags, character, currentTags, pass });
                    }
                }
            }
        }
    });

    test('a missing filter becomes an empty one, and the intermediate boolean format gets a state', () => {
        const none = { uid: 4 };
        migrateCharacterFilter(none);
        expect(none.characterFilter).toEqual([]);

        const intermediate = { uid: 5, characterFilter: [{ type: CHARACTER, name: 'Alice', exclude: true }, { type: TAG, name: 't1' }] };
        migrateCharacterFilter(intermediate);
        expect(intermediate.characterFilter).toEqual([item(CHARACTER, 'Alice', EXCLUDED), item(TAG, 't1', ONE_OF)]);
    });

    test('an entry already in the current format is left alone', () => {
        const filter = [item(PERSONA, 'me.png', REQUIRED)];
        const entry = { uid: 6, characterFilter: structuredClone(filter) };
        migrateCharacterFilter(entry);
        expect(entry.characterFilter).toEqual(filter);
    });
});

describe('legacy slash command fields', () => {
    const passes = (entry, character, tags = []) => evaluateCharacterFilter(entry.characterFilter, { character, tags }).pass;

    test('new names and tags of an excluding filter are excluded', () => {
        const entry = { characterFilter: [item(CHARACTER, 'Alice', EXCLUDED)] };
        setLegacyCharacterFilterItems(entry, CHARACTER, ['Bob']);
        setLegacyCharacterFilterItems(entry, TAG, ['t1']);
        expect(entry).toEqual({ characterFilter: [item(CHARACTER, 'Bob', EXCLUDED), item(TAG, 't1', EXCLUDED)] });
    });

    test('exclude is remembered while the filter is empty', () => {
        const entry = { characterFilter: [] };
        setLegacyCharacterFilterExclude(entry, true);
        expect(isCharacterFilterExcluding(entry)).toBe(true);
        setLegacyCharacterFilterItems(entry, CHARACTER, ['Alice']);
        expect(entry).toEqual({ characterFilter: [item(CHARACTER, 'Alice', EXCLUDED)] });

        setLegacyCharacterFilterItems(entry, CHARACTER, []);
        expect(isCharacterFilterExcluding(entry)).toBe(true);
        setLegacyCharacterFilterExclude(entry, false);
        expect(entry).toEqual({ characterFilter: [] });
        expect(isCharacterFilterExcluding(entry)).toBe(false);
    });

    test('names and tags must both match, in whichever order they are set', () => {
        const names = { [CHARACTER]: ['Alice', 'Bob'], [TAG]: ['t1', 't2'] };
        for (const order of [[CHARACTER, TAG], [TAG, CHARACTER]]) {
            const entry = { characterFilter: [] };
            order.forEach(type => setLegacyCharacterFilterItems(entry, type, names[type]));
            expect(passes(entry, 'Bob', ['t2'])).toBe(true);
            expect(passes(entry, 'Bob')).toBe(false);
            expect(passes(entry, 'Carol', ['t2'])).toBe(false);
        }
    });

    test('tags that are alternatives to other items stay so', () => {
        const entry = { characterFilter: [item(CHARACTER, 'Alice', ONE_OF), item(TAG, 't1', ONE_OF)] };
        const before = structuredClone(entry);
        setLegacyCharacterFilterExclude(entry, false);
        expect(entry).toEqual(before);
        setLegacyCharacterFilterItems(entry, CHARACTER, ['Bob']);
        expect(passes(entry, 'Bob')).toBe(true);
        expect(passes(entry, 'Carol', ['t1'])).toBe(true);
    });

    test('a group is dropped only when nothing else is left', () => {
        const tag = { ...item(TAG, 't1', ONE_OF), group: 'tag' };
        const mixed = [item(CHARACTER, 'Alice', ONE_OF), { ...tag }];
        dropLastCharacterFilterGroup(mixed);
        expect(mixed[1]).toEqual(tag);

        const entry = { characterFilter: mixed };
        setLegacyCharacterFilterItems(entry, CHARACTER, []);
        expect(entry.characterFilter).toEqual([item(TAG, 't1', ONE_OF)]);
    });

    test('items of other types keep their state, and turning exclude off keeps required items', () => {
        const entry = { characterFilter: [item(PERSONA, 'me.png', REQUIRED), item(TAG, 't1', EXCLUDED)] };
        setLegacyCharacterFilterItems(entry, CHARACTER, ['Alice']);
        expect(entry.characterFilter).toEqual([item(PERSONA, 'me.png', REQUIRED), item(TAG, 't1', EXCLUDED), item(CHARACTER, 'Alice', ONE_OF)]);
        setLegacyCharacterFilterExclude(entry, false);
        expect(entry.characterFilter[0].state).toBe(REQUIRED);
        expect(entry.characterFilter[1].state).toBe(ONE_OF);
    });
});

describe('evaluateCharacterFilter', () => {
    const current = { character: 'Alice', tags: ['t1', 't2'], persona: 'me.png' };

    test('an empty or absent filter lets everything through', () => {
        expect(evaluateCharacterFilter([], current).pass).toBe(true);
        expect(evaluateCharacterFilter(undefined, current).pass).toBe(true);
    });

    test('"one of" passes when any item of the group matches, across types', () => {
        expect(evaluateCharacterFilter([item(CHARACTER, 'Bob', ONE_OF), item(TAG, 't2', ONE_OF)], current).pass).toBe(true);
        expect(evaluateCharacterFilter([item(CHARACTER, 'Bob', ONE_OF), item(PERSONA, 'other.png', ONE_OF)], current)).toEqual({ pass: false, reason: 'no oneOf item matched' });
    });

    test('every required item has to match', () => {
        expect(evaluateCharacterFilter([item(CHARACTER, 'Alice', REQUIRED), item(TAG, 't1', REQUIRED), item(PERSONA, 'me.png', REQUIRED)], current).pass).toBe(true);
        expect(evaluateCharacterFilter([item(CHARACTER, 'Alice', REQUIRED), item(TAG, 't9', REQUIRED)], current)).toEqual({ pass: false, reason: 'required item not matched' });
    });

    test('a required character or persona makes the "one of" items of its type redundant', () => {
        const filter = [item(CHARACTER, 'Alice', REQUIRED), item(CHARACTER, 'Bob', ONE_OF)];
        expect(evaluateCharacterFilter(filter, current).pass).toBe(true);
        expect(evaluateCharacterFilter(filter, { ...current, character: 'Bob' }).pass).toBe(false);
        // Items of other types still count
        expect(evaluateCharacterFilter([...filter, item(TAG, 't9', ONE_OF)], current).pass).toBe(false);
        expect(evaluateCharacterFilter([item(TAG, 't1', REQUIRED), item(TAG, 't9', ONE_OF)], current).pass).toBe(false);
    });

    test('an excluded match wins over everything else', () => {
        const filter = [item(CHARACTER, 'Alice', REQUIRED), item(TAG, 't1', ONE_OF), item(PERSONA, 'me.png', EXCLUDED)];
        expect(evaluateCharacterFilter(filter, current)).toEqual({ pass: false, reason: 'excluded item matched' });
        expect(evaluateCharacterFilter(filter, { ...current, persona: 'other.png' }).pass).toBe(true);
    });

    test('a filter of only excluded items passes whenever none of them matches', () => {
        expect(evaluateCharacterFilter([item(CHARACTER, 'Bob', EXCLUDED)], current).pass).toBe(true);
    });

    test('nothing matches when no character or persona is active, and unknown types never match', () => {
        expect(evaluateCharacterFilter([item(CHARACTER, '', ONE_OF)], {}).pass).toBe(false);
        expect(evaluateCharacterFilter([item(PERSONA, 'me.png', REQUIRED)], { character: 'Alice' }).pass).toBe(false);
        expect(evaluateCharacterFilter([item('group', 'x', ONE_OF)], current).pass).toBe(false);
    });
});
