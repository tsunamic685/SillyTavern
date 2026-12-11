import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

const TEST_GROUP_ID = 'test-last-group-member-id';

/**
 * Intercepts group chat API calls so tests can open a synthetic group without
 * mutating server state on disk.
 *
 * @param {import('@playwright/test').Page} page
 */
async function mockGroupEndpoints(page) {
    await page.route('**/api/chats/group/get', async (route) => {
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify([{ chat_metadata: { tainted: true } }]),
        });
    });
    await page.route('**/api/chats/group/save', async (route) => {
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ result: 'ok' }),
        });
    });
    await page.route('**/api/groups/edit', async (route) => {
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({}),
        });
    });
}

test.describe('{{lastGroupMember}} macro', () => {
    test.beforeEach(testSetup.awaitST);

    test('is registered in MacroRegistry under the names category', async ({ page }) => {
        const meta = await page.evaluate(async () => {
            const { MacroRegistry, MacroCategory } = await import('./scripts/macros/engine/MacroRegistry.js');
            const def = MacroRegistry.getMacro('lastGroupMember');
            return {
                exists: !!def,
                name: def?.name,
                category: def?.category,
                expectedCategory: MacroCategory.NAMES,
                minArgs: def?.minArgs,
                maxArgs: def?.maxArgs,
            };
        });

        expect(meta.exists).toBe(true);
        expect(meta.name).toBe('lastGroupMember');
        expect(meta.category).toBe(meta.expectedCategory);
        expect(meta.minArgs).toBe(0);
        expect(meta.maxArgs).toBe(0);
    });

    for (const experimentalEngine of [true, false]) {
        const engineLabel = experimentalEngine ? 'new macro engine' : 'legacy macro engine';

        test.describe(engineLabel, () => {
            test('returns empty string in solo chats even when character messages exist', async ({ page }) => {
                const output = await page.evaluate(async (useExperimental) => {
                    const { chat, substituteParams } = await import('./script.js');
                    const { resetSelectedGroup } = await import('./scripts/group-chats.js');
                    const { power_user } = await import('./scripts/power-user.js');

                    power_user.experimental_macro_engine = useExperimental;
                    resetSelectedGroup();
                    chat.splice(0, chat.length,
                        { name: 'User', is_user: true, is_system: false, mes: 'Hi' },
                        { name: 'SoloChar', is_user: false, is_system: false, mes: 'Hello!' },
                    );

                    return substituteParams('Last: [{{lastGroupMember}}]');
                }, experimentalEngine);

                expect(output).toBe('Last: []');
            });

            test('returns empty string in group chats with no character replies', async ({ page }) => {
                await mockGroupEndpoints(page);

                const output = await page.evaluate(async ({ useExperimental, groupId }) => {
                    const { chat, substituteParams, system_message_types } = await import('./script.js');
                    const { groups, openGroupById } = await import('./scripts/group-chats.js');
                    const { power_user } = await import('./scripts/power-user.js');

                    power_user.experimental_macro_engine = useExperimental;
                    groups.push({
                        id: groupId,
                        name: 'Test Group',
                        members: [],
                        disabled_members: [],
                        chat_id: 'test-group-chat-empty',
                        chats: ['test-group-chat-empty'],
                    });
                    await openGroupById(groupId);

                    const whenEmpty = substituteParams('[{{lastGroupMember}}]');

                    chat.splice(0, chat.length,
                        { name: 'User', is_user: true, is_system: false, mes: 'Hello everyone' },
                        { name: 'System', is_user: false, is_system: true, mes: 'Hidden system message' },
                        { name: 'Narrator', is_user: false, is_system: false, mes: 'Narration', extra: { type: system_message_types.NARRATOR } },
                    );
                    const whenOnlyNonChar = substituteParams('[{{lastGroupMember}}]');

                    return { whenEmpty, whenOnlyNonChar };
                }, { useExperimental: experimentalEngine, groupId: TEST_GROUP_ID });

                expect(output.whenEmpty).toBe('[]');
                expect(output.whenOnlyNonChar).toBe('[]');
            });

            test('returns the name of the last replying group member, ignoring user, system, and narrator messages', async ({ page }) => {
                await mockGroupEndpoints(page);

                const output = await page.evaluate(async ({ useExperimental, groupId }) => {
                    const { chat, substituteParams, system_message_types } = await import('./script.js');
                    const { groups, openGroupById } = await import('./scripts/group-chats.js');
                    const { power_user } = await import('./scripts/power-user.js');

                    power_user.experimental_macro_engine = useExperimental;
                    groups.push({
                        id: groupId,
                        name: 'Test Group',
                        members: ['alice.png', 'bob.png'],
                        disabled_members: ['bob.png'],
                        chat_id: 'test-group-chat-replies',
                        chats: ['test-group-chat-replies'],
                    });
                    await openGroupById(groupId);

                    chat.splice(0, chat.length,
                        { name: 'Alice', is_user: false, is_system: false, mes: 'Hey!', original_avatar: 'alice.png' },
                        { name: 'User', is_user: true, is_system: false, mes: 'Hi Alice' },
                        { name: 'Bob', is_user: false, is_system: false, mes: 'Hi there', original_avatar: 'bob.png' },
                        { name: 'User', is_user: true, is_system: false, mes: 'What next?' },
                        { name: 'System', is_user: false, is_system: true, mes: 'System notice' },
                        { name: 'Narrator', is_user: false, is_system: false, mes: 'Time passes.', extra: { type: system_message_types.NARRATOR } },
                    );

                    const mutedMemberResult = substituteParams('{{lastGroupMember}}');
                    const lowerCaseResult = substituteParams('{{lastgroupmember}}');

                    // Removed member (not in group.members) should still be returned if they replied last
                    chat.push({ name: 'Charlie', is_user: false, is_system: false, mes: 'Passing through', original_avatar: 'charlie.png' });
                    const removedMemberResult = substituteParams('{{lastGroupMember}}');

                    // Swipe in progress on the last message should be excluded
                    chat.push({
                        name: 'Alice',
                        is_user: false,
                        is_system: false,
                        mes: '',
                        original_avatar: 'alice.png',
                        swipes: ['First draft'],
                        swipe_id: 1,
                    });
                    const duringSwipeResult = substituteParams('{{lastGroupMember}}');

                    return {
                        mutedMemberResult,
                        lowerCaseResult,
                        removedMemberResult,
                        duringSwipeResult,
                    };
                }, { useExperimental: experimentalEngine, groupId: TEST_GROUP_ID });

                expect(output.mutedMemberResult).toBe('Bob');
                expect(output.lowerCaseResult).toBe('Bob');
                expect(output.removedMemberResult).toBe('Charlie');
                expect(output.duringSwipeResult).toBe('Charlie');
            });
        });
    }
});
