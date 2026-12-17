const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {Script} = require('node:vm');
const assets = ['index.html', 'app.js', 'dsp_core.js', 'pipeline.js', 'visualizer.js', 'studio.css', 'spectrum.js', '.nojekyll'];
const html = fs.readFileSync('index.html','utf8');
for (const [,asset] of html.matchAll(/(?:src|href)="([^":]+\.(?:js|css))"/g)) {
    assert(assets.includes(asset), 'Missing runtime asset ' + asset);
}
for (const asset of assets.filter(n=>/\.(js|css)$/.test(n))) {
    assert(html.includes('"'+asset+'"'), 'Unlinked runtime asset ' + asset);
    if (asset.endsWith('.js')) new Script(fs.readFileSync(asset,'utf8'),{filename:asset});
}
fs.mkdirSync('site',{recursive:true});
for(const file of assets) fs.copyFileSync(file,path.join('site',file));
assert.deepEqual(fs.readdirSync('site').sort(),assets.sort(),'Build in a clean site directory');
console.log('Static studio ready');
