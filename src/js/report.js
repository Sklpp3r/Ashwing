// Describes the shape of the current Steam page so a broken step can be fixed. Only field names and
// structure are included: no values, no text, no tokens, and long numbers are masked.
const mask = (s) => String(s || '').replace(/\/id\/[^/?#]+/g, '/id/X').replace(/\d{4,}/g, 'N').replace(/[a-f0-9]{16,}/gi, 'X').slice(0, 160);
const lines = ['page ' + mask(location.pathname), 'SetShowcaseConfig ' + typeof window.SetShowcaseConfig];
// Steam's own page functions that deal with showcases. This is public code, not account data.
for (const name of Object.keys(window).filter((k) => /showcase/i.test(k) && typeof window[k] === 'function').slice(0, 30))
  lines.push(`function ${String(window[name]).replace(/\s+/g, ' ').replace(/\d{4,}/g, 'N').slice(0, 900)}`);
const block = document.getElementById('showcases');
for (const form of [...document.forms, ...(block ? [block] : [])]) {
  lines.push(`${form.tagName} #${mask(form.getAttribute('id'))} action=${mask(form.getAttribute('action')).split('?')[0]}`);
  for (const el of form.querySelectorAll('input, select, textarea, [onclick]')) {
    if (lines.length > 600) break;
    const click = el.getAttribute('onclick');
    const holds = /publishedfileid|purchaseid/.test(el.name) ? ` holds=${!el.value ? 'empty' : el.value === '0' ? '0' : 'id'}` : '';
    lines.push(`  ${el.tagName.toLowerCase()} type=${el.type || ''} id=${mask(el.id)} name=${mask(el.name)}${holds}` +
      (click ? ` onclick=${mask(click.replace(/(['"]).*?\1/g, "''"))}` : ''));
    if (el.tagName === 'SELECT' && /showcase/i.test(el.name))
      for (const o of el.options)
        lines.push(`    option value=${mask(o.value)} attrs=${[...o.attributes].map((a) => a.name).join(',')} disabled=${o.disabled}`);
  }
}
return lines.join('\n');
