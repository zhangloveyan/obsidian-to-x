declare const __MXP_BUILD_ID__: string;

/** Injected into the bundle, independent of the files currently on disk. */
export const BUILD_ID = typeof __MXP_BUILD_ID__ === 'string' ? __MXP_BUILD_ID__ : 'development';
