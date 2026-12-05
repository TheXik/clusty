/* Clusty site settings, in one place for every page.
   - testflight: the public TestFlight link for iPhone and Apple Watch (it must start with
     https://testflight.apple.com/). The HTML carries the same link as its no-JavaScript fallback,
     next to a note that Apple is still reviewing the beta: run `grep -rn 'data-testflight' site`
     after a change. Empty it and every page shows the pending line instead of the button.
   - domain: fills every element with data-domain. The HTML carries the same text as its
     no-JavaScript fallback: run `grep -rn 'data-domain' site` after a change. */
window.CLUSTY = {
  domain: "clusty.lukashellesch.com",
  testflight: "https://testflight.apple.com/join/ppEg2Byf"
};
