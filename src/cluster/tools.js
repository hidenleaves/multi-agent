import { deviceInfo } from '../providers/openclaw.js';

// Only side-effect-free operations may use the queue's automatic lease retries.
const routes = new Map([['resources','native'],['sha256','native'],[deviceInfo,'openclaw']]);
export const tools = Object.freeze([...routes.keys()]);
export const providerFor = tool => routes.get(tool);
