// Runs on Steam's own artwork upload page. Fills in the form the way a person would, including the
// long-artwork trick: telling Steam the image is 1000 wide and 1 tall keeps its full height.
const P = __PARAMS__;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const form =
  document.querySelector('#SubmitItemForm') ||
  [...document.forms].find((f) => f.querySelector('input[type=file]'));
if (!form) throw new Error('Steam did not show its upload form. The account may be limited.');

const raw = atob(window.__rs.join(''));
delete window.__rs;
const bytes = new Uint8Array(raw.length);
for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);

const input = form.querySelector('input[type=file]');
const transfer = new DataTransfer();
transfer.items.add(new File([bytes], P.name, { type: P.mime }));
input.files = transfer.files;
input.dispatchEvent(new Event('change', { bubbles: true }));
// Steam's page now reads the image's size. Going on before that would let it overwrite ours, and big
// files take a while. Our own copy of the image shows how long reading it takes on this computer.
const read = new Promise((ok) => {
  const image = new Image();
  image.onload = image.onerror = ok;
  image.src = URL.createObjectURL(input.files[0]);
});
let since = 0;
read.then(() => { since = performance.now(); });
const sized = () => Number((form.querySelector('[name="image_width"]') || document.querySelector('#image_width'))?.value) > 0;
for (let i = 0; i < 200 && !sized(); i++) {
  if (since && performance.now() - since > 3000) break; // This form does not fill it in.
  await sleep(100);
}
await sleep(100);

const field = (name) => form.querySelector(`[name="${name}"]`);
const title = field('title');
if (!title) throw new Error('Steam changed its upload form: no title field.');
title.value = P.title;

const visibility = [...form.querySelectorAll('[name="visibility"]')];
for (const el of visibility) {
  if (el.type === 'radio') el.checked = el.value === String(P.visibility);
  else el.value = String(P.visibility);
}

// The user confirmed ownership in the app before this ran.
for (const box of form.querySelectorAll('input[type=checkbox]')) {
  if (/agree|certif|terms|own/i.test(box.id + box.name) && !box.checked) box.click();
}

const sizes = [];
if (P.long) {
  const width = field('image_width') || document.querySelector('#image_width');
  const height = field('image_height') || document.querySelector('#image_height');
  if (!width || !height) throw new Error('Steam changed its upload form: no image size fields.');
  width.value = 1000;
  height.value = 1;
  sizes.push([width, 1000], [height, 1]);
  // Without their ids, Steam's page can no longer write the real size back.
  width.removeAttribute('id');
  height.removeAttribute('id');
}

const clicks = (root, pattern) =>
  [...root.querySelectorAll('a, button, input[type=submit]')].find((b) => pattern.test(b.getAttribute('onclick') || ''));
const button = clicks(form, /submit/i) || clicks(document, /submititem/i);
if (input.files.length !== 1) throw new Error('Steam\'s page did not take the file. Try again.');
for (let i = 0; i < 50 && button && (button.disabled || button.classList.contains('btn_disabled')); i++) await sleep(100);
window.__sent = true;
setTimeout(() => {
  for (const [el, value] of sizes) el.value = value;
  if (button) button.click();
  else if (form.requestSubmit) form.requestSubmit();
  else form.submit();
}, 100);
return true;
