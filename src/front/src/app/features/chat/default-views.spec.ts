import { canHideView, DEFAULT_VIEWS, firstVisibleChatView, hasSwitchableViews, isHiddenSelection } from './default-views';

describe('default views', () => {
    it('lists the six built-in views in rail order, Contacts last', () => {
        expect(DEFAULT_VIEWS.map((v) => v.id)).toEqual(['all', 'direct', 'groups', 'channels', 'unread', 'contacts']);
    });

    it('lets Contacts always be hidden', () => {
        expect(canHideView(['all', 'direct', 'groups', 'channels'], 'contacts')).toBeTrue();
    });

    it('never lets All chats be hidden', () => {
        expect(canHideView([], 'all')).toBeFalse();
        expect(canHideView([], 'unread')).toBeTrue();
    });

    it('has nothing to switch between once every view but All chats is hidden', () => {
        expect(hasSwitchableViews([])).toBeTrue();
        expect(hasSwitchableViews(['direct', 'groups', 'channels', 'unread'])).toBeTrue(); // Contacts left
        expect(hasSwitchableViews(['direct', 'groups', 'channels', 'unread', 'contacts'])).toBeFalse();
    });

    it('falls back to the first chat view that is still visible', () => {
        expect(firstVisibleChatView()).toBe('all');
        expect(isHiddenSelection(['direct'], 'direct')).toBeTrue();
        expect(isHiddenSelection(['direct'], 'all')).toBeFalse();
        expect(isHiddenSelection(['direct'], 'folder:abc')).toBeFalse();
    });
});
