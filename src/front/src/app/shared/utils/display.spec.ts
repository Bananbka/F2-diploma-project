import { avatarKindFor, chatTitle, dayLabel, groupInitials, initials } from './display';

describe('groupInitials', () => {
    it('takes the first letter of up to two words', () => {
        expect(groupInitials('Game night')).toBe('GN');
        expect(groupInitials('Weekend trip to Lviv')).toBe('WT');
        expect(groupInitials('family')).toBe('F');
    });

    it('ignores a leading # and other decoration', () => {
        expect(groupInitials('#general')).toBe('G');
        expect(groupInitials('# dev ops')).toBe('DO');
        expect(groupInitials('--- team ---')).toBe('T');
    });

    it('skips emoji when there are letters, and uses the emoji when there are none', () => {
        expect(groupInitials('🎮 Game night')).toBe('GN');
        expect(groupInitials('🎮')).toBe('🎮');
        expect(groupInitials('🎮🎲')).toBe('🎮');
    });

    it('handles non-Latin scripts and digits', () => {
        expect(groupInitials('Робоча група')).toBe('РГ');
        expect(groupInitials('2024 plans')).toBe('2P');
    });

    it('is empty when there is nothing to show, so the icon takes over', () => {
        expect(groupInitials('')).toBe('');
        expect(groupInitials('###')).toBe('');
        expect(groupInitials('   ')).toBe('');
    });
});

describe('initials', () => {
    it('keeps first and last for a person', () => {
        expect(initials('Ada Lovelace')).toBe('AL');
        expect(initials('Cher')).toBe('CH');
    });

    it('never splits an emoji or expands a capital', () => {
        expect(initials('🎮🎲 Club')).toBe('🎮C');
        expect(initials('🎮')).toBe('🎮');
        expect(initials('ßeta Ähm')).toBe('SÄ');
        expect(initials('ßa')).toBe('SA');
        expect(groupInitials('ßeta group')).toBe('SG');
    });

    it('handles digits-only and empty names', () => {
        expect(initials('2024')).toBe('20');
        expect(groupInitials('2024')).toBe('2');
        expect(initials('   ')).toBe('??');
    });
});

describe('avatarKindFor and chatTitle', () => {
    it('gives only groups and channels the group treatment', () => {
        expect(avatarKindFor('group')).toBe('group');
        expect(avatarKindFor('channel')).toBe('channel');
        expect(avatarKindFor('private')).toBe('person');
        expect(avatarKindFor(undefined)).toBe('person');
    });

    it('names a deleted peer and an untitled chat', () => {
        expect(chatTitle({ chat_type: 'private', title: 'Bob', peer_is_deleted: true })).toBe('Deleted user');
        expect(chatTitle({ chat_type: 'channel', title: null })).toBe('Channel');
        expect(chatTitle({ chat_type: 'group', title: null })).toBe('Untitled chat');
        expect(chatTitle({ chat_type: 'group', title: 'Team' })).toBe('Team');
        expect(chatTitle({ chat_type: 'group', title: '' })).toBe('Untitled chat');
        expect(chatTitle({ chat_type: 'channel', title: '   ' })).toBe('Channel');
    });
});

describe('dayLabel', () => {
    const now = new Date(2026, 11, 20, 0, 5);
    const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m, d, h, min).toISOString();

    it('says Today for the same local day, including either midnight edge', () => {
        expect(dayLabel(at(2026, 11, 20, 0, 0), now)).toBe('Today');
        expect(dayLabel(at(2026, 11, 20, 23, 59), now)).toBe('Today');
    });

    it('says Yesterday across midnight even when under an hour apart', () => {
        expect(dayLabel(at(2026, 11, 19, 23, 59), now)).toBe('Yesterday');
        expect(dayLabel(at(2026, 11, 19, 0, 0), now)).toBe('Yesterday');
    });

    it('uses a date without a year inside the current year', () => {
        const expected = new Date(2026, 3, 17).toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
        expect(dayLabel(at(2026, 3, 17), now)).toBe(expected);
        expect(dayLabel(at(2026, 3, 17), now)).not.toContain('2026');
        expect(dayLabel(at(2026, 11, 18), now)).not.toBe('Yesterday');
    });

    it('adds the year for another year, and handles the new-year boundary', () => {
        expect(dayLabel(at(2025, 3, 17), now)).toContain('2025');
        const newYear = new Date(2027, 0, 1, 0, 5);
        expect(dayLabel(at(2026, 11, 31, 23, 59), newYear)).toBe('Yesterday');
        expect(dayLabel(at(2026, 11, 30), newYear)).toContain('2026');
    });

    it('is empty for an invalid stamp', () => {
        expect(dayLabel('nope', now)).toBe('');
    });
});
