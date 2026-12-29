// a .md file in a web tab. the server puts this and the file's text in one page (server.ts), which runs in an opaque origin
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import './style.css'

const page = document.querySelector('main')!
page.innerHTML = DOMPurify.sanitize(marked.parse(JSON.parse(document.querySelector('#text')!.textContent!), { async: false }))
// marked gives headings no ids, and a contents list links to them
for (const heading of page.querySelectorAll('h1, h2, h3, h4, h5, h6')) heading.id ||= heading.textContent!.trim().toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').replaceAll(' ', '-')
// sites go to the default browser. other links are files beside this one, and open here
for (const link of page.querySelectorAll('a')) if (/^(https?:)?\/\//i.test(link.getAttribute('href') ?? '')) { link.target = '_blank'; link.rel = 'noopener noreferrer' }
// the page was at its anchor before there was anything to find
if (location.hash) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView()
