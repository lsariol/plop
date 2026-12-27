// The number on the app's icon and the notifications, which go once their things were seen.

const TAG = 'plop-arrived'; // as in sw.js
const ASKED = '?inbox'; // the address a notification opens when no window was there

export function createAttention({ inbox, panes, showInbox }) {
    let last = null;
    let wasSeen = false;

    async function closeNotifications() {
        const registration = await navigator.serviceWorker?.getRegistration();
        ((await registration?.getNotifications?.({ tag: TAG })) ?? []).forEach((n) => n.close());
    }

    function render() {
        const { unread } = inbox;
        if (unread !== last) (unread > 0 ? navigator.setAppBadge?.(unread) : navigator.clearAppBadge?.())?.catch(() => {}); // an extra
        last = unread;
        const isSeen = unread === 0 && panes.isInFront('inbox') && document.visibilityState === 'visible';
        if (isSeen && !wasSeen) closeNotifications().catch((err) => console.warn('Old notifications stay', err));
        wasSeen = isSeen;
    }

    navigator.serviceWorker?.addEventListener('message', ({ data }) => {
        if (data === 'inbox') showInbox();
    });
    document.addEventListener('visibilitychange', () => {
        last = null; // the service worker may have changed it meanwhile
        render();
    });

    return {
        render,
        /** Shows the Inbox if a notification opened this window. */
        start() {
            if (location.search !== ASKED) return;
            history.replaceState(history.state, '', location.pathname);
            showInbox();
        },
    };
}
