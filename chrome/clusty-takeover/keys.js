// Approval public keys (X9.63, base64) of the paired phones. `pajama takeover install` writes the real
// list into the INSTALLED copy (<PAJAMA_HOME>/takeover/extension/keys.js). This repo copy pins none,
// so the extension loaded from the repo refuses every takeover.
export const APPROVAL_KEYS = [];
