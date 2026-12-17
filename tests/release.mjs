import { readFileSync, readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const hosts = ['https://mwmeyers03.github.io/AcousticLens-WebDSP/', 'https://acoustic-lens.vercel.app/'];
const files = readdirSync('site').filter(name => !name.startsWith('.'));
const normalize = s => s.replace(/\r\n/g,'\n');
async function verify(host) {
    for (let attempt = 0; attempt < 8; attempt++) {
        try {
            await Promise.all(files.map(async name => {
                const url = new URL(name === 'index.html' ? '.' : name,host);
                url.searchParams.set('check', Date.now());
                const res = await fetch(url, {signal: AbortSignal.timeout(12000)});
                if (!res.ok || normalize(await res.text()) !== normalize(readFileSync('site/'+name,'utf8')))
                    throw Error(name+' differs from build at '+host+' (HTTP '+res.status+')');
            }));
            console.log(host, files.length, 'files match');
            return;
        } catch (error) {
            console.warn(error.message);
            if (attempt === 7) throw error;
            await delay(10000);
        }
    }
}
await Promise.all(hosts.map(verify));
