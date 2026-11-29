import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

const DRAWERS = ['left-nav-panel', 'WorldInfo', 'user-settings-block', 'Backgrounds', 'right-nav-panel'];

/**
 * Toggles a drawer and records it in each frame.
 * @param {import('@playwright/test').Page} page
 * @param {string} id Drawer ID
 * @param {number[]} [toggleTimes] Times to toggle the drawer at, in milliseconds
 * @param {number} [duration] How long to record
 * @returns {Promise<{ time: number, display: string, height: number, hidden: number }[]>} Frames, with the hidden part in percent
 */
async function record(page, id, toggleTimes = [0], duration = 600) {
    return await page.evaluate(async ({ id, toggleTimes, duration }) => {
        const drawer = document.getElementById(id);
        const toggle = drawer.closest('.drawer').querySelector('.drawer-toggle');
        const frames = [];
        const start = performance.now();
        const times = [...toggleTimes];
        while (performance.now() - start < duration) {
            while (times.length && performance.now() - start >= times[0]) {
                times.shift();
                toggle.click();
            }
            await new Promise(resolve => requestAnimationFrame(resolve));
            const style = getComputedStyle(drawer);
            const inset = style.clipPath.match(/^inset\(0px 0px ([\d.e-]+)%/);
            frames.push({ time: performance.now() - start, display: style.display, height: drawer.offsetHeight, hidden: inset ? Number(inset[1]) : 0 });
        }
        return frames;
    }, { id, toggleTimes, duration });
}

test.describe('Top bar drawers', () => {
    test.beforeEach(async ({ page }) => {
        // Don't change the settings of the user
        await page.route('**/api/settings/save', route => route.fulfill({ json: { result: 'ok' } }));
        await testSetup.awaitST({ page });
        await page.evaluate(() => {
            $('.pinnedOpen').removeClass('pinnedOpen');
            $('.openDrawer').toggleClass('openDrawer closedDrawer');
            $('.openIcon').toggleClass('openIcon closedIcon');
        });
        await page.waitForFunction(() => !document.querySelector('.closingDrawer'));
    });

    for (const id of DRAWERS) {
        test(`${id} slides open and closed at its full size`, async ({ page }) => {
            // The size can change when a drawer is opened for the first time, such as by loading icons
            await record(page, id);
            await record(page, id);

            const opening = await record(page, id);
            const last = opening[opening.length - 1];
            expect(last.display).not.toBe('none');
            expect(last.hidden).toBe(0);
            expect(opening.filter(x => x.hidden > 5 && x.hidden < 95).length).toBeGreaterThan(2);
            expect(new Set(opening.map(x => x.height))).toEqual(new Set([last.height]));
            opening.slice(1).forEach((x, i) => expect(x.hidden).toBeLessThanOrEqual(opening[i].hidden));

            const closing = await record(page, id);
            const visible = closing.filter(x => x.display !== 'none');
            expect(closing[closing.length - 1].display).toBe('none');
            expect(new Set(visible.map(x => x.height))).toEqual(new Set([last.height]));
            expect(new Set(visible.map(x => x.display))).toEqual(new Set([last.display]));
            expect(visible.filter(x => x.hidden > 5 && x.hidden < 95).length).toBeGreaterThan(2);
            visible.slice(1).forEach((x, i) => expect(x.hidden).toBeGreaterThanOrEqual(visible[i].hidden));
            expect(await page.locator('.closingDrawer').count()).toBe(0);
        });
    }

    test('an interrupted animation continues in the other direction', async ({ page }) => {
        await record(page, 'WorldInfo');
        // Close and open again before it's closed
        const frames = await record(page, 'WorldInfo', [0, 120], 800);
        expect(frames.every(x => x.display !== 'none')).toBe(true);
        expect(Math.max(...frames.map(x => x.hidden))).toBeLessThan(100);
        expect(frames[frames.length - 1].hidden).toBe(0);
        await expect(page.locator('#WorldInfo')).toHaveClass(/openDrawer/);
        expect(await page.locator('.closingDrawer').count()).toBe(0);

        // Close, open and close
        const end = await record(page, 'WorldInfo', [0, 100, 160], 900);
        expect(end[end.length - 1].display).toBe('none');
        expect(await page.locator('.closingDrawer').count()).toBe(0);
    });

    test('opening another drawer closes the previous one', async ({ page }) => {
        await record(page, 'WorldInfo');
        await record(page, 'user-settings-block', [0], 900);
        await expect(page.locator('#WorldInfo')).toBeHidden();
        await expect(page.locator('#user-settings-block')).toBeVisible();
        expect(await page.evaluate(() => document.getElementById('user-settings-block').getAnimations().length)).toBe(0);
    });

    test('pressing Escape again does not open a closing drawer', async ({ page }) => {
        for (const id of ['user-settings-block', 'WorldInfo']) {
            await record(page, id);
            await page.keyboard.press('Escape');
            await page.keyboard.press('Escape');
            await expect(page.locator(`#${id}`)).toBeHidden();
            await expect(page.locator(`#${id}`)).toHaveClass(/closedDrawer/);
        }
    });

    test('drawers are not animated with reduced motion', async ({ page }) => {
        await page.evaluate(async () => (await import('/script.js')).setAnimationDuration(0));
        const opening = await record(page, 'WorldInfo', [0], 150);
        expect(opening.every(x => x.display !== 'none' && x.hidden === 0)).toBe(true);
        const closing = await record(page, 'WorldInfo', [0], 150);
        expect(closing.every(x => x.display === 'none')).toBe(true);
    });

    test('scroll position is kept when closing', async ({ page }) => {
        await record(page, 'user-settings-block');
        const getScrollTop = () => page.evaluate(() => Math.max(...[...document.querySelectorAll('#user-settings-block, #user-settings-block *')].map(x => x.scrollTop)));
        await page.evaluate(() => {
            const drawer = document.getElementById('user-settings-block');
            $('<div>').height(3000).appendTo(drawer);
            drawer.scrollTop = 200;
        });
        expect(await getScrollTop()).toBe(200);
        await page.evaluate(() => document.querySelector('#user-settings-button .drawer-toggle').click());
        expect(await getScrollTop()).toBe(200);
    });
});

test.describe('Top bar drawers on mobile', () => {
    test.use({ viewport: { width: 400, height: 800 } });
    test.beforeEach(testSetup.awaitST);

    for (const id of DRAWERS) {
        test(`${id} keeps its size while closing`, async ({ page }) => {
            await page.route('**/api/settings/save', route => route.fulfill({ json: { result: 'ok' } }));
            const opening = await record(page, id);
            const { height, display } = opening[opening.length - 1];
            const closing = await record(page, id);
            const visible = closing.filter(x => x.display !== 'none');
            expect(visible.length).toBeGreaterThan(3);
            expect(new Set(visible.map(x => `${x.height} ${x.display}`))).toEqual(new Set([`${height} ${display}`]));
            expect(closing[closing.length - 1].display).toBe('none');
        });
    }
});
