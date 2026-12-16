/**
 * Local contact window for automated calls: 8:00 AM until before 11:00 PM in
 * the RECIPIENT's local time.
 *
 * US/Canada (+1) numbers are mapped by area code to a time zone. Area codes not
 * listed here (Eastern, split-zone or unknown) are treated strictly: a call is
 * allowed only when it is inside the window on BOTH the East and West coasts
 * (11 AM – 11 PM Eastern), so nobody is called early in Pacific time.
 * Other countries use the country's zone from timezoneHelper.
 */
const moment = require('moment-timezone');
const tzHelper = require('./timezoneHelper');

const START_HOUR = 8;   // 8:00 AM
const END_HOUR = 23;    // calls must start before 11:00 PM

const ZONES = {
  'America/Chicago': [
    205, 251, 256, 334, 659, 938,                                   // AL
    479, 501, 870,                                                   // AR
    217, 224, 309, 312, 331, 447, 464, 618, 630, 708, 730, 773, 779, 815, 847, 861, 872, // IL
    319, 515, 563, 641, 712,                                         // IA
    316, 620, 785, 913,                                              // KS
    270, 364,                                                        // KY (west)
    225, 318, 337, 504, 985,                                         // LA
    218, 320, 507, 612, 651, 763, 952,                               // MN
    228, 601, 662, 769,                                              // MS
    314, 417, 557, 573, 636, 660, 816, 975,                          // MO
    402, 531,                                                        // NE (east)
    701,                                                             // ND
    405, 539, 572, 580, 918,                                         // OK
    605,                                                             // SD
    615, 629, 731, 901, 931,                                         // TN (middle/west)
    210, 214, 254, 281, 325, 346, 361, 409, 430, 432, 469, 512, 682, 713, 726, 737, 806, 817, 830, 832, 903, 936, 940, 945, 956, 972, 979, // TX
    262, 274, 414, 534, 608, 715, 920,                               // WI
    219,                                                             // IN (northwest)
  ],
  'America/Denver': [
    303, 719, 720, 970, 983,                                         // CO
    208, 986,                                                        // ID
    406,                                                             // MT
    505, 575,                                                        // NM
    385, 435, 801,                                                   // UT
    307,                                                             // WY
    915,                                                             // TX (El Paso)
  ],
  'America/Phoenix': [480, 520, 602, 623, 928],                     // AZ (no DST)
  'America/Los_Angeles': [
    209, 213, 279, 310, 323, 341, 350, 369, 408, 415, 424, 442, 510, 530, 559, 562, 619, 626, 628, 650, 657, 661, 669, 707, 714, 747, 760, 805, 818, 820, 831, 840, 858, 909, 916, 925, 949, 951, // CA
    702, 725, 775,                                                   // NV
    458, 503, 541, 971,                                              // OR
    206, 253, 360, 425, 509, 564,                                    // WA
  ],
  'America/Anchorage': [907],
  'Pacific/Honolulu': [808],
};

const BY_AREA = new Map();
for (const [zone, codes] of Object.entries(ZONES)) for (const c of codes) BY_AREA.set(String(c), zone);

// Clearly Eastern area codes (most of the US population); everything else falls to the strict rule.
const EASTERN = new Set([
  201, 202, 203, 207, 212, 215, 216, 220, 223, 229, 231, 234, 239, 240, 248, 267, 272, 276, 301, 302, 304, 305, 315, 321, 326, 330, 332, 336, 339, 347, 351, 352, 380, 386, 401, 404, 407, 410, 412, 413, 419, 423, 434, 440, 443, 445, 448, 470, 475, 478, 484, 502, 508, 513, 516, 517, 518, 540, 551, 561, 567, 570, 571, 585, 586, 603, 606, 607, 609, 610, 614, 616, 617, 631, 640, 646, 656, 667, 678, 680, 681, 689, 703, 704, 706, 716, 717, 718, 724, 727, 732, 734, 740, 743, 754, 757, 762, 765, 770, 772, 774, 781, 786, 802, 803, 804, 810, 813, 814, 828, 838, 839, 843, 845, 848, 854, 856, 857, 859, 860, 862, 863, 864, 865, 878, 904, 908, 910, 912, 914, 917, 919, 929, 934, 937, 939, 941, 947, 948, 954, 959, 973, 978, 980, 984, 989,
].map(String));
const STRICT = ['America/New_York', 'America/Los_Angeles'];

/** Time zones whose local time must all be inside the window for this phone. */
function zonesFor(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  const nanp = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : (digits.length === 10 && !String(phone).trim().startsWith('+') ? digits : null);
  if (nanp) {
    const area = nanp.slice(0, 3);
    if (BY_AREA.has(area)) return [BY_AREA.get(area)];
    if (EASTERN.has(area)) return ['America/New_York'];
    return STRICT;
  }
  const tz = tzHelper.detectTimeZone(phone || '', '').timeZone;
  return [tz || 'America/New_York'];
}

// India: 8 AM – before 10 PM IST (stricter of the two rules we were given, so both are met).
const END_HOUR_BY_ZONE = { 'Asia/Kolkata': 22, 'Asia/Calcutta': 22 };
const endHour = zone => END_HOUR_BY_ZONE[zone] ?? END_HOUR;

function inWindowAt(zone, when) {
  const h = moment(when).tz(zone).hour();
  return h >= START_HOUR && h < endHour(zone);
}

/** 'US' (+1), 'IN' (+91) or null — automated calls are only placed to these. */
function countryOf(phone) {
  const raw = String(phone || '').trim();
  const digits = raw.replace(/\D/g, '');
  if ((digits.length === 11 && digits.startsWith('1')) || (digits.length === 10 && !raw.startsWith('+'))) return 'US';
  if (digits.length === 12 && digits.startsWith('91')) return 'IN';
  return null;
}

/**
 * { ok, zones, localTimes, country, supported, nextOpenAt } — ok when it is
 * 8 AM – before 11 PM (US, the recipient's own zone, DST-aware) or 8 AM – before
 * 10 PM IST (India) for the recipient. `timeZone` (IANA, from a verified Prep365
 * profile or request) wins over the phone's area code when it matches the country.
 * Numbers outside the US and India are not supported (ok=false).
 */
function checkContactWindow(phone, when = new Date(), timeZone = null) {
  const country = countryOf(phone);
  let zones = zonesFor(phone);
  if (timeZone && moment.tz.zone(String(timeZone))) {
    const tz = String(timeZone);
    const tzIsIndia = /^Asia\/(Kolkata|Calcutta)$/.test(tz);
    if ((country === 'IN' && tzIsIndia) || (country === 'US' && /^(America|Pacific)\//.test(tz))) zones = [tz];
  }
  if (country === 'IN') zones = ['Asia/Kolkata'];
  const supported = country === 'US' || country === 'IN';
  return {
    ok: supported && zones.every(z => inWindowAt(z, when)),
    zones,
    country,
    supported,
    localTimes: zones.map(z => `${moment(when).tz(z).format('h:mm A')} ${moment(when).tz(z).format('z')}`),
    nextOpenAt: supported ? nextOpen(zones, when) : null,
  };
}

/** Earliest moment (≥ when) inside the window in every zone, on a 15-minute grid. */
function nextOpen(zones, when = new Date()) {
  let t = moment(when);
  for (let i = 0; i < 4 * 48; i++) {
    if (zones.every(z => inWindowAt(z, t))) return t.toDate();
    t = t.clone().add(15, 'minutes').startOf('minute');
    t.minutes(Math.floor(t.minutes() / 15) * 15);
  }
  return null;
}

/** Recipient's local calendar date (YYYY-MM-DD) — the day the attempt limits count in. */
function localDay(phone, when = new Date(), timeZone = null) {
  const zone = checkContactWindow(phone, when, timeZone).zones[0] || 'America/New_York';
  return moment(when).tz(zone).format('YYYY-MM-DD');
}

/** 8:00 AM on the recipient's next local calendar day. */
function nextLocalMorning(phone, when = new Date(), timeZone = null) {
  const zones = checkContactWindow(phone, when, timeZone).zones;
  const base = moment(when).tz(zones[0] || 'America/New_York').add(1, 'day').startOf('day').hour(START_HOUR);
  return nextOpen(zones, base.toDate()) || base.toDate();
}

module.exports = { checkContactWindow, zonesFor, countryOf, localDay, nextLocalMorning, nextOpen, START_HOUR, END_HOUR };
