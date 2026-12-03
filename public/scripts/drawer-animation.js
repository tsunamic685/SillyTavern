import { animation_duration } from '../script.js';

const CLOSING_CLASS = 'closingDrawer';
/** Fallback timeout in case an animation stalls (e.g. background tab) */
const FINISH_TIMEOUT = 200;

/**
 * @typedef {object} DrawerAnimation
 * @property {Animation} animation
 * @property {number} timeout
 */

/** @type {Map<HTMLElement, DrawerAnimation>} */
const drawerAnimations = new Map();

/** @param {HTMLElement} drawer */
function finishDrawerAnimation(drawer) {
    const drawerAnimation = drawerAnimations.get(drawer);
    drawerAnimations.delete(drawer);
    drawer.classList.remove(CLOSING_CLASS);
    if (drawerAnimation) {
        clearTimeout(drawerAnimation.timeout);
        drawerAnimation.animation.onfinish = null;
        drawerAnimation.animation.cancel();
    }
}

/**
 * Slides a drawer open or closed using `clip-path` (avoiding per-frame reflow), reversing in-flight animations.
 * @param {HTMLElement} drawer
 * @param {boolean} isOpen
 */
function animateDrawer(drawer, isOpen) {
    if (!animation_duration) {
        finishDrawerAnimation(drawer);
        return;
    }

    const duration = animation_duration * 2;
    let drawerAnimation = drawerAnimations.get(drawer);
    if (drawerAnimation && drawerAnimation.animation.playState !== 'running') {
        finishDrawerAnimation(drawer);
        drawerAnimation = undefined;
    }

    drawer.classList.toggle(CLOSING_CLASS, !isOpen);

    if (drawerAnimation) {
        clearTimeout(drawerAnimation.timeout);
        drawerAnimation.animation.reverse();
    } else {
        const animation = drawer.animate(
            { clipPath: ['inset(0 0 100% 0)', 'inset(0)'] },
            { duration, easing: 'ease-in-out', fill: 'both' },
        );
        if (!isOpen) {
            animation.reverse();
        }
        animation.onfinish = () => {
            if (drawerAnimations.get(drawer)?.animation === animation && animation.playState === 'finished') {
                finishDrawerAnimation(drawer);
            }
        };
        drawerAnimation = { animation, timeout: 0 };
        drawerAnimations.set(drawer, drawerAnimation);
    }
    drawerAnimation.timeout = window.setTimeout(() => finishDrawerAnimation(drawer), duration + FINISH_TIMEOUT);
}

/**
 * Animates the drawers of the top bar whenever they are opened or closed.
 */
export function initDrawerAnimations() {
    const holder = document.getElementById('top-settings-holder');
    if (!holder) {
        return;
    }

    // Runs before the next frame, so closed drawers don't disappear in between
    const observer = new MutationObserver(records => {
        /** @type {Map<HTMLElement, boolean>} */
        const wasOpen = new Map();
        for (const { target, oldValue } of records) {
            if (target instanceof HTMLElement && target.classList.contains('drawer-content') && !wasOpen.has(target)) {
                wasOpen.set(target, /(^|\s)openDrawer(\s|$)/.test(oldValue ?? ''));
            }
        }
        for (const [drawer, wasDrawerOpen] of wasOpen) {
            const isOpen = drawer.classList.contains('openDrawer');
            if (isOpen !== wasDrawerOpen) {
                animateDrawer(drawer, isOpen);
            }
        }
    });

    observer.observe(holder, { subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
}
