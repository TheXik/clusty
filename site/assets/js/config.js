/* Clusty site settings, in one place for every page.
   - testflight: the public TestFlight link for iPhone and Apple Watch. Paste it between the quotes
     (it must start with https://testflight.apple.com/). While it is empty, every page shows
     "link coming in a few hours" instead of the button.
   - domain: fills every element with data-domain. The HTML carries the same text as its
     no-JavaScript fallback: run `grep -rn 'data-domain' site` after a change. */
window.CLUSTY = {
  domain: "clusty.lukashellesch.com",
  testflight: "https://testflight.apple.com/join/ppEg2Byf"
};
