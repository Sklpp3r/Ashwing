// Runs on the upload page after the form was sent. Tells how it is going.
const seen = (e) => e.getClientRects().length > 0;
const error = document.querySelector('#message, .error_ctn, .sharedfiles_error');
const waiting = '.waiting_dialog_container, .waiting_dialog_throbber, .LoadingWrapper, [class*="throbber" i], progress';
const open = [...document.querySelectorAll('.newmodal')].filter((m) => seen(m) && ![...m.querySelectorAll(waiting)].some(seen));
const dialog = open.map((m) => (m.querySelector('.newmodal_content') || m).innerText.trim()).filter(Boolean).join(' ').slice(0, 300);
const title = open.map((m) => m.querySelector('.newmodal_header')?.innerText || '').join(' ');
return {
  url: location.href,
  same: window.__sent === true,
  text: error ? error.innerText.trim().slice(0, 300) : '',
  dialog,
  refused: /error|fail|unable|cannot|can't|too (large|big)|larger|smaller than|not allowed|invalid|denied|hata|ba\u015far\u0131s\u0131z|b\u00fcy\u00fck/i.test(`${title} ${dialog}`),
};
