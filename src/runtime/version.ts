import { CONTRACT_VERSION } from '../generated/meta.ts';

/** This SDK's version (kept equal to package.json by a unit test). */
export const SDK_VERSION = '0.1.0';

/** `portos-js/<sdkVersion> contract/<contractVersion>`, sent as User-Agent and X-Portos-Client. */
export const USER_AGENT = `portos-js/${SDK_VERSION} contract/${CONTRACT_VERSION}`;
