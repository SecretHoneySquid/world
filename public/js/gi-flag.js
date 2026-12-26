// The switch for ray-traced probe lighting (gi.js): ?gi=0 in the link leaves it out of the page
// (the look as before it: no probes, nothing in the composite, no exposure retune), ?gi=1 asks for
// it. Without the parameter it follows DEFAULT. Read once, when the page loads (post-gpu.js builds
// its composite with it); gi.js has a console switch (__world.gi.enabled) for a quick comparison in
// the same page.

const param = new URLSearchParams(location.search).get('gi');
export const DEFAULT = true;
/** Whether the page was asked for probe lighting (the quality level decides whether it runs). */
export const GI_ON = param === null ? DEFAULT : !/^(0|off|false|no)$/i.test(param);
