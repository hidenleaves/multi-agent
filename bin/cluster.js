#!/usr/bin/env node
import { main } from '../src/cluster/service.js';
await main(process.argv.slice(2));
