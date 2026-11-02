import ipaddr from 'ipaddr.js';

export function isPublicIp(ip: string): boolean {
    try {
        return ipaddr.process(ip).range() === 'unicast';
    } catch {
        return false;
    }
}
