// With JavaScript disabled the same links open the original screenshots.
const gallery = document.querySelector('.gallery');
if (gallery) {
  const shots = [...gallery.querySelectorAll('.shot')];
  const buttons = [...gallery.querySelectorAll('.views a')].map((link, index) => {
    const button = document.createElement('button');
    button.append(...link.childNodes);
    button.setAttribute('aria-pressed', String(index === 0));
    button.addEventListener('click', () => {
      buttons.forEach((item, i) => item.setAttribute('aria-pressed', String(i === index)));
      shots.forEach((shot, i) => { shot.hidden = i !== index; });
    });
    link.replaceWith(button);
    return button;
  });

  const dialog = document.querySelector('dialog');
  if (dialog?.showModal) {
    for (const shot of document.querySelectorAll('.shot, .phones a')) {
      shot.addEventListener('click', event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        const image = shot.querySelector('img').cloneNode();
        image.loading = 'eager';
        if (image.height > image.width) image.classList.add('portrait');
        const viewer = dialog.querySelector('.full-image');
        viewer.replaceChildren(image);
        dialog.showModal();
        viewer.scrollLeft = 0;
      });
    }
    dialog.addEventListener('click', event => {
      if (event.target === dialog) dialog.close();
    });
  }
}

if (navigator.clipboard?.writeText) {
  for (const code of document.querySelectorAll('pre > code')) {
    const button = document.createElement('button');
    button.className = 'copy';
    button.setAttribute('aria-label', 'Copy commands');
    button.title = 'Copy commands';
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('class', 'icon');
    icon.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(icon.namespaceURI, 'path');
    path.setAttribute('d', 'M9 8h11v13H9zM15 5V3H4v13h2');
    icon.append(path);
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    button.append(icon, status);
    let timer;
    button.addEventListener('click', async () => {
      clearTimeout(timer);
      try {
        await navigator.clipboard.writeText(code.textContent);
        status.textContent = 'Copied';
      } catch {
        const selection = window.getSelection();
        selection.selectAllChildren(code);
        status.textContent = 'Copy the selected text';
      }
      timer = setTimeout(() => { status.textContent = ''; }, 2500);
    });
    code.after(button);
  }
}
