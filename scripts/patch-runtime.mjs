#!/usr/bin/env node
// 对官方 runtime/renderer 的 WebUI 兼容性最小补丁：
// 1. renderer-BcKdw8vs.js: 将 wb-extension:// 改写为同源 /_wb/ext/
// 2. skeleton-bootstrap.js: 骨架屏超时由 25e3 延长至 60e3
import fs from 'node:fs';
import path from 'node:path';

const runtimeDir = process.argv[2] || './runtime';
const assetsDir = path.join(runtimeDir, 'renderer', 'assets');
const skelFile = path.join(runtimeDir, 'renderer', 'skeleton', 'skeleton-bootstrap.js');

for (const name of fs.readdirSync(assetsDir)) {
  if (/^renderer-.*\.js$/.test(name)) {
    const p = path.join(assetsDir, name);
    let s = fs.readFileSync(p, 'utf8');
    const target = 'let{registerRemotes:t}=await loadMFRuntime(),n=e.busterKey?appendUrlQuery(e.remoteEntry,`wbv`,e.busterKey):e.remoteEntry;';
    const repl = 'let{registerRemotes:t}=await loadMFRuntime(),_re=typeof e.remoteEntry==`string`&&e.remoteEntry.startsWith(`wb-extension://`)?`/_wb/ext/`+e.remoteEntry.slice(15):e.remoteEntry,n=e.busterKey?appendUrlQuery(_re,`wbv`,e.busterKey):_re;';
    if (s.includes(target)) {
      s = s.replace(target, repl);
      fs.writeFileSync(p, s, 'utf8');
      console.log('patched', name);
    }
  }
}

if (fs.existsSync(skelFile)) {
  let sk = fs.readFileSync(skelFile, 'utf8');
  if (sk.includes('25e3')) {
    sk = sk.replace(/25e3/g, '60e3');
    fs.writeFileSync(skelFile, sk, 'utf8');
    console.log('patched skeleton-bootstrap.js');
  }
}
