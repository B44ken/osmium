// what a pc and the hosted page must agree on. the page has its own copy in site/pc.ts: change both together
export const API = 1
export const helloText = (host: string, nonce: string) => `osmium hello ${host} ${nonce}`
