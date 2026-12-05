// Electron can install its binary lazily on first launch. Resolve it once during
// the build so parallel and multiremote sessions never race concurrent installs.
import 'electron';
