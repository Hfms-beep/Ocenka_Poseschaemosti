// Параметры, считанные с маячка демонстрационной аудитории 201.
const uuid = 'fda50693-a4e2-4fb1-afcf-c6eb07647825';
const major = 1;
const minor = 201;

const identifiers = Buffer.alloc(4);
identifiers.writeUInt16BE(major, 0);
identifiers.writeUInt16BE(minor, 2);

export const beaconRoomId = 1;
export const roomBeacon = {
  uuid,
  major,
  minor,
  manufacturer: 0xffff,
  prefix: '0215' + uuid.replaceAll('-', '') + identifiers.toString('hex'),
};

export function matchesRoomBeacon(beacon) {
  return typeof beacon?.packet === 'string' && /^[0-9a-f]{46}$/i.test(beacon.packet)
    && beacon.packet.toLowerCase().startsWith(roomBeacon.prefix);
}
