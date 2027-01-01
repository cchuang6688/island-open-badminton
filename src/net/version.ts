/** Version of the online protocol (signalling messages and, later, the game messages). Both peers and the
 * signalling server must agree; the server answers `{t:'error', code:'version_mismatch'}` otherwise. */
export const NET_PROTOCOL_VERSION = 1;
