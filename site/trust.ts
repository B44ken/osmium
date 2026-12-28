// these pages let no html into the dom unwashed (_headers requires it): nothing a pc sends may run here
import DOMPurify from 'dompurify'
;(window as any).trustedTypes?.createPolicy('default', { createHTML: (html: string) => DOMPurify.sanitize(html) })
