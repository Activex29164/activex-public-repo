#!/usr/bin/env node
// Prints a random 24-character access code (about 120 bits).
// Unambiguous alphabet (no 0/O, 1/l/I); easy to type from a password manager.
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789abcdefghijkmnpqrstuvwxyz';
const limit = 256 - (256 % alphabet.length);
let code = '';
while (code.length < 24) {
  for (const byte of crypto.getRandomValues(new Uint8Array(32))) {
    if (byte < limit && code.length < 24) code += alphabet[byte % alphabet.length];
  }
}
console.log(code.replace(/(.{6})(?=.)/g, '$1-'));
