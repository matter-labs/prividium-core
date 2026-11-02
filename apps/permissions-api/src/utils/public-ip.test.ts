import { describe, expect, it } from 'vitest';
import { isPublicIp } from './public-ip';

describe('isPublicIp', () => {
    it.each(['8.8.8.8', '2606:4700::1111', '::ffff:8.8.8.8'])('treats %s as public', (ip) => {
        expect(isPublicIp(ip)).toBe(true);
    });

    it.each([
        '10.1.2.3',
        '172.16.0.1',
        '192.168.1.1',
        '127.0.0.1',
        '169.254.1.1',
        '100.64.0.1',
        '::1',
        'fe80::1',
        'fd00::1',
        '::ffff:10.0.0.1',
        '0.0.0.0',
        'not-an-ip',
        ''
    ])('treats %s as non-public', (ip) => {
        expect(isPublicIp(ip)).toBe(false);
    });
});
