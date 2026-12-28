// the shell's page. the pc serves it (server.ts), and so does the hosted page (site/build.ts)
export const shellPage = (head: string, script: string) => `<!doctype html><html lang=en><meta charset=utf-8><title>osmium</title>
<meta name=viewport content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content"><meta name=theme-color media="(pointer: coarse)" content=#303133>
${head}<body><div id=views></div><div id=edge></div><aside><div class=list></div><button class=new aria-label="new tab">+</button></aside><dialog aria-label="new tab"></dialog><script type=module src=${script}></script></body></html>`
