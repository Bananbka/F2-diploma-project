/**
 * Fixed shard layout for the unlock success burst, taken verbatim from the UI kit (generated once
 * with a fixed seed there, so the burst is identical every time). Coordinates are in the 340x460
 * viewBox of the backdrop; `fx`/`fy` are where a shard starts relative to its resting place.
 */
export interface Shard {
    points: string;
    fill: string;
    fx: number;
    fy: number;
    r: number;
    /** Resting opacity: 0.14 to 0.48 so the text above stays readable. */
    o: number;
    delay: number;
}

export const SHARDS: readonly Shard[] = [
    { points: '17.0,452.1 -18.4,411.3 8.5,379.8', fill: '#8b5cf6', fx: 162, fy: -187, r: 35, o: 0.32, delay: 0.1 },
    { points: '76.1,143.7 67.3,130.8 139.4,146.1', fill: '#7c3aed', fx: 84, fy: 56, r: 110, o: 0.18, delay: 0.09 },
    { points: '259.9,236.2 179.9,326.1 195.8,301.0', fill: '#6d28d9', fx: -47, fy: -34, r: -53, o: 0.24, delay: 0.12 },
    { points: '231.7,348.4 136.5,310.9 150.9,352.1', fill: '#4c1d95', fx: -19, fy: -102, r: -35, o: 0.45, delay: 0.04 },
    { points: '242.3,450.8 215.7,453.9 191.9,434.7', fill: '#8b5cf6', fx: -53, fy: -188, r: -69, o: 0.32, delay: 0.11 },
    { points: '125.7,356.7 104.3,389.6 195.3,375.6', fill: '#5b21b6', fx: 14, fy: -161, r: 23, o: 0.38, delay: 0.04 },
    { points: '141.6,156.2 130.1,149.6 83.0,203.1', fill: '#c4b5fd', fx: 55, fy: 48, r: -73, o: 0.17, delay: 0.08 },
    { points: '92.2,255.0 97.2,173.3 97.8,173.1', fill: '#5b21b6', fx: 115, fy: 19, r: -127, o: 0.4, delay: 0.03 },
    { points: '38.8,61.3 -18.4,12.1 37.0,66.3', fill: '#6d28d9', fx: 137, fy: 221, r: 103, o: 0.22, delay: 0.01 },
    { points: '117.2,-48.0 240.5,19.1 195.9,81.1', fill: '#8b5cf6', fx: 3, fy: 221, r: -61, o: 0.33, delay: 0.03 },
    { points: '78.6,234.5 71.0,238.1 90.2,261.6', fill: '#4c1d95', fx: 94, fy: -29, r: 49, o: 0.45, delay: 0.11 },
    { points: '94.0,396.7 24.8,348.6 20.7,464.7', fill: '#6d28d9', fx: 150, fy: -170, r: -69, o: 0.44, delay: 0.05 },
    { points: '266.8,228.7 275.3,290.0 272.4,268.2', fill: '#c4b5fd', fx: -125, fy: -26, r: 128, o: 0.25, delay: 0.08 },
    { points: '278.5,400.1 262.2,416.2 295.5,379.6', fill: '#5b21b6', fx: -121, fy: -186, r: -14, o: 0.3, delay: 0.02 },
    { points: '172.0,237.5 189.9,278.1 258.2,245.5', fill: '#5b21b6', fx: -53, fy: -10, r: 58, o: 0.32, delay: 0.04 },
    { points: '124.0,321.1 105.8,257.3 119.8,278.4', fill: '#4c1d95', fx: 86, fy: -71, r: 68, o: 0.47, delay: 0.07 },
    { points: '251.7,417.3 253.5,415.6 264.6,408.1', fill: '#5b21b6', fx: -73, fy: -177, r: -95, o: 0.46, delay: 0.03 },
    { points: '262.5,114.6 205.5,75.2 198.3,137.5', fill: '#5b21b6', fx: -57, fy: 114, r: 80, o: 0.16, delay: 0.12 },
    { points: '80.0,440.7 33.3,400.8 86.8,434.6', fill: '#7c3aed', fx: 113, fy: -189, r: -5, o: 0.36, delay: 0.13 },
    { points: '52.4,192.1 13.4,203.0 36.6,233.7', fill: '#a78bfa', fx: 138, fy: 38, r: -16, o: 0.4, delay: 0.11 },
    { points: '282.7,345.5 281.0,389.3 270.8,365.2', fill: '#8b5cf6', fx: -150, fy: -134, r: 35, o: 0.39, delay: 0.09 },
    { points: '239.2,406.0 373.8,361.4 268.8,415.3', fill: '#c4b5fd', fx: -125, fy: -153, r: 54, o: 0.26, delay: 0.09 },
    {
        points: '320.0,391.1 346.2,379.5 326.9,328.5',
        fill: '#7c3aed',
        fx: -147,
        fy: -127,
        r: -15,
        o: 0.38,
        delay: 0.11,
    },
    { points: '179.4,369.5 172.3,410.0 170.1,383.1', fill: '#a78bfa', fx: -21, fy: -166, r: -42, o: 0.45, delay: 0.09 },
    { points: '309.6,50.0 312.1,81.1 328.4,64.4', fill: '#5b21b6', fx: -122, fy: 171, r: -75, o: 0.45, delay: 0.12 },
    { points: '224.2,75.0 244.4,62.3 234.9,68.7', fill: '#a78bfa', fx: -65, fy: 144, r: 118, o: 0.25, delay: 0.07 },
    { points: '193.2,301.5 224.2,371.9 169.6,328.2', fill: '#5b21b6', fx: -29, fy: -123, r: -72, o: 0.34, delay: 0.08 },
    { points: '227.8,358.2 202.2,343.9 220.4,337.6', fill: '#4c1d95', fx: -42, fy: -139, r: 109, o: 0.41, delay: 0.06 },
    { points: '291.0,134.0 333.5,158.2 298.3,256.7', fill: '#4c1d95', fx: -105, fy: 33, r: 117, o: 0.19, delay: 0.12 },
    { points: '61.9,28.2 50.2,35.5 32.4,60.4', fill: '#7c3aed', fx: 144, fy: 188, r: -93, o: 0.3, delay: 0.04 },
    { points: '177.9,112.7 149.6,93.7 172.7,85.5', fill: '#8b5cf6', fx: 6, fy: 121, r: -29, o: 0.31, delay: 0.08 },
    { points: '305.4,288.1 335.2,308.1 384.4,377.9', fill: '#7c3aed', fx: -151, fy: -120, r: 12, o: 0.36, delay: 0.05 },
    { points: '185.1,71.3 158.8,76.0 158.3,50.2', fill: '#4c1d95', fx: 2, fy: 168, r: 87, o: 0.16, delay: 0.11 },
    { points: '-12.1,373.4 28.3,329.6 47.4,348.0', fill: '#6d28d9', fx: 148, fy: -119, r: -121, o: 0.36, delay: 0.02 },
    { points: '275.4,314.4 241.0,368.6 245.5,365.4', fill: '#c4b5fd', fx: -83, fy: -113, r: 46, o: 0.44, delay: 0.06 },
    { points: '293.6,300.2 272.8,330.6 278.0,327.3', fill: '#5b21b6', fx: -119, fy: -142, r: 90, o: 0.43, delay: 0.08 },
    { points: '288.6,185.3 277.0,255.3 327.2,223.4', fill: '#8b5cf6', fx: -102, fy: 15, r: 92, o: 0.42, delay: 0.11 },
    { points: '234.0,109.8 222.4,88.1 233.0,95.8', fill: '#5b21b6', fx: -102, fy: 130, r: 53, o: 0.31, delay: 0.1 },
];
