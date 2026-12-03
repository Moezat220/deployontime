// What the settings tests share: load(), which loads a made-up config.json on a roomy computer and collects the
// warnings, and that computer's readings.
import { loadSettings } from "./settings.mjs";

export const collect = () => { const seen = []; return { seen, warn: (text) => seen.push(text) }; };
// The computer the settings are loaded on is handed in, so no test depends on the cores or the control group of the
// one that runs it: 8 cores and no CPU limit unless a test names another.
export const ROOMY = () => ({ cores: 8, cpuLimit: null });
export const load = (config, env = {}, cpus = ROOMY) => {
    const c = collect();
    return { settings: loadSettings(env, { configText: JSON.stringify(config), warn: c.warn, cpus }), warnings: c.seen };
};
