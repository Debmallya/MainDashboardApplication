const sidebarToggle = document.querySelector('.sidebar-toggle');

if (sidebarToggle) {
    const preferenceKey = 'workroom.sidebarCollapsed';
    let collapsed = false;
    try {
        collapsed = localStorage.getItem(preferenceKey) === 'true';
    } catch {
        // Keep the toggle usable when storage is unavailable.
    }

    function updateSidebar() {
        document.body.classList.toggle('sidebar-collapsed', collapsed);
        sidebarToggle.setAttribute('aria-expanded', String(!collapsed));
        const label = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
        sidebarToggle.setAttribute('aria-label', label);
    }

    updateSidebar();
    sidebarToggle.hidden = false;
    sidebarToggle.addEventListener('click', () => {
        document.body.classList.add('sidebar-motion');
        collapsed = !collapsed;
        updateSidebar();
        try {
            localStorage.setItem(preferenceKey, String(collapsed));
        } catch {
            // The layout still updates for the current page.
        }
    });

    const navigation = document.getElementById(sidebarToggle.getAttribute('aria-controls'));
    const tooltipTriggers = navigation.querySelectorAll('.nav-link, .sidebar-toggle');
    for (const trigger of tooltipTriggers) {
        trigger.addEventListener('pointerenter', () => trigger.removeAttribute('data-tooltip-dismissed'));
        trigger.addEventListener('focus', () => trigger.removeAttribute('data-tooltip-dismissed'));
    }
    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape' || !collapsed) return;
        for (const trigger of tooltipTriggers) {
            if (trigger.matches(':hover, :focus-visible')) {
                trigger.setAttribute('data-tooltip-dismissed', '');
            }
        }
    });
}

const clock = document.querySelector('#live-time');
const date = document.querySelector('#live-date');

if (clock && date) {
    const timeZone = 'Asia/Kolkata';
    const timeFormat = new Intl.DateTimeFormat(undefined, {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', numberingSystem: 'latn', timeZone,
    });
    const dateFormat = new Intl.DateTimeFormat(undefined, {
        weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone,
    });
    const localDateFormat = new Intl.DateTimeFormat('sv-SE', {
        year: 'numeric', month: '2-digit', day: '2-digit', timeZone,
    });

    function updateClock() {
        const now = new Date();
        clock.textContent = timeFormat.format(now);
        clock.dateTime = timeFormat.format(now) + '+05:30';
        date.textContent = dateFormat.format(now);
        date.dateTime = localDateFormat.format(now);
    }

    updateClock();
    setInterval(updateClock, 1000);
}

for (const option of document.querySelectorAll('[data-content-option]')) {
    const checkbox = option.querySelector('input[type="checkbox"]');
    const amount = option.querySelector('input[inputmode="decimal"]');
    const unit = option.querySelector('select');

    function syncAmount() {
        amount.disabled = !checkbox.checked;
        unit.disabled = !checkbox.checked;
        amount.required = checkbox.checked;
    }

    checkbox.addEventListener('change', syncAmount);
    syncAmount();
}

for (const group of document.querySelectorAll('[data-content-required]')) {
    const choices = Array.from(group.querySelectorAll('input[type="checkbox"]'));
    if (!choices.length) continue;

    function validateSelection() {
        choices[0].setCustomValidity(
            choices.some((choice) => choice.checked) ? '' : 'Select at least one content type.',
        );
    }

    group.addEventListener('change', validateSelection);
    validateSelection();
}

let activeChart = null;

for (const composition of document.querySelectorAll('[data-capacity-composition]')) {
    const ring = composition.querySelector('[data-ring-slices]');
    const slices = JSON.parse(ring.dataset.ringSlices);
    const label = ring.querySelector('[data-ring-label]');
    const share = ring.querySelector('[data-ring-share]');
    const amount = ring.querySelector('[data-ring-amount]');
    const initial = [label.textContent, share.textContent, amount.textContent];
    const reset = composition.querySelector('[data-ring-reset]');
    const categories = [...composition.querySelectorAll('[data-ring-focus]')];
    const categoryDetails = new Map(categories.map((category) => [category.dataset.ringFocus, category.dataset]));
    const usage = JSON.parse(ring.dataset.ringUsage);
    const usedShare = Number.parseFloat(ring.style.getPropertyValue('--used-share'));
    const inner = ring.querySelector('.capacity-ring-inner');
    const center = ring.querySelector('.capacity-ring-label');
    const tooltip = composition.querySelector('[data-ring-tooltip]');
    const [tooltipTitle, tooltipAmount, tooltipBytes] = tooltip.children;

    function hideTooltip() {
        tooltip.hidden = true;
    }

    function showSlice(event) {
        if (event.pointerType === 'touch') return;
        const rect = ring.getBoundingClientRect();
        const x = event.clientX - rect.left - rect.width / 2;
        const y = event.clientY - rect.top - rect.height / 2;
        const distance = Math.hypot(x, y);
        const angle = (Math.atan2(x, -y) / (2 * Math.PI) * 100 + 100) % 100;
        const innerRadius = inner.getBoundingClientRect().width / 2;
        let detail;
        if (distance <= rect.width / 2 && distance >= innerRadius) {
            detail = categoryDetails.get(slices.find((slice) => angle < slice.end)?.index);
        } else if (distance >= center.getBoundingClientRect().width / 2 && distance < innerRadius - inner.clientLeft) {
            detail = usage[angle < usedShare ? 0 : 1];
        }
        if (!detail) {
            hideTooltip();
            return;
        }

        tooltipTitle.textContent = detail.ringName;
        tooltipAmount.textContent = `${detail.ringValue} · ${detail.ringPercent} of capacity`;
        tooltipBytes.textContent = detail.ringBytes;
        tooltip.hidden = false;
        const margin = 8;
        const gap = 12;
        const left = Math.min(event.clientX + gap, window.innerWidth - tooltip.offsetWidth - margin);
        const below = event.clientY + gap;
        const top = below + tooltip.offsetHeight + margin <= window.innerHeight
            ? below : event.clientY - tooltip.offsetHeight - gap;
        tooltip.style.left = `${Math.max(margin, left)}px`;
        tooltip.style.top = `${Math.max(margin, top)}px`;
    }

    ring.addEventListener('pointermove', showSlice);
    ring.addEventListener('pointerleave', hideTooltip);
    ring.addEventListener('pointercancel', hideTooltip);
    window.addEventListener('resize', hideTooltip);
    document.querySelector('.app-viewport')?.addEventListener('scroll', hideTooltip, { passive: true });

    function select(category = null) {
        const selected = category?.dataset;
        for (const option of categories) option.setAttribute('aria-pressed', String(option === category));
        reset.setAttribute('aria-pressed', String(!selected));
        if (selected) {
            const stops = slices.map((slice) => {
                const color = slice.index === selected.ringFocus ? slice.color : 'var(--ring-muted-slice)';
                return `${color} ${slice.interval}`;
            });
            ring.style.setProperty('--capacity-focus-gradient', stops.join(', '));
            label.textContent = selected.ringName;
            share.textContent = selected.ringPercent;
            amount.textContent = selected.ringValue;
        } else {
            ring.style.removeProperty('--capacity-focus-gradient');
            [label.textContent, share.textContent, amount.textContent] = initial;
        }
    }

    for (const category of categories) {
        category.addEventListener('click', () => select(category.getAttribute('aria-pressed') === 'true' ? null : category));
    }
    reset.addEventListener('click', () => select());
}

for (const chart of document.querySelectorAll('[data-chart-highlights]')) {
    const buttons = [...chart.querySelectorAll('[data-chart-highlight]')];
    const segments = chart.querySelectorAll('[data-chart-segment]');

    for (const button of buttons) {
        button.addEventListener('click', () => {
            const active = button.getAttribute('aria-pressed') === 'true' ? buttons[0] : button;
            const key = active.dataset.chartHighlight;
            for (const option of buttons) option.setAttribute('aria-pressed', String(option === active));
            for (const segment of segments) {
                segment.classList.toggle('segment-muted', Boolean(key && segment.dataset.chartSegment !== key));
            }
        });
    }
}

for (const chart of document.querySelectorAll('[data-chart-interaction]')) {
    const trigger = chart.querySelector('.chart-trigger');
    const popover = chart.querySelector('.chart-popover');
    let hovering = false;
    let pinned = false;

    function close() {
        pinned = false;
        popover.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
        activeChart = null;
    }

    function position() {
        const anchor = trigger.getBoundingClientRect();
        const gutter = 8;
        const below = window.innerHeight - anchor.bottom - gutter;
        const above = anchor.top - gutter;
        const width = popover.offsetWidth;
        popover.style.maxHeight = '';
        const placeBelow = popover.offsetHeight <= below || below >= above;
        popover.style.maxHeight = `${Math.max(1, placeBelow ? below : above)}px`;
        popover.style.left = `${Math.max(gutter, Math.min(anchor.right - width, window.innerWidth - width - gutter))}px`;
        popover.style.top = `${placeBelow ? anchor.bottom : anchor.top - popover.offsetHeight}px`;
    }

    function open() {
        if (activeChart?.element !== chart) {
            activeChart?.close();
            activeChart = { element: chart, close, position };
        }
        popover.hidden = false;
        position();
        trigger.setAttribute('aria-expanded', 'true');
    }

    chart.addEventListener('pointerenter', (event) => {
        if (event.pointerType !== 'touch') {
            hovering = true;
            open();
        }
    });
    chart.addEventListener('pointerleave', () => {
        hovering = false;
        if (!pinned && !chart.querySelector(':focus-visible') && !popover.hidden) close();
    });
    trigger.addEventListener('focus', () => {
        if (trigger.matches(':focus-visible')) open();
    });
    chart.addEventListener('focusout', (event) => {
        if (!chart.contains(event.relatedTarget) && !hovering && !pinned && !popover.hidden) close();
    });
    trigger.addEventListener('click', () => {
        if (pinned) {
            close();
        } else {
            pinned = true;
            open();
        }
    });
}

window.addEventListener('resize', () => activeChart?.position());
document.querySelector('.app-viewport')?.addEventListener('scroll', () => activeChart?.position(), { passive: true });

document.addEventListener('pointerdown', (event) => {
    if (activeChart && !activeChart.element.contains(event.target)) activeChart.close();
});
document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && activeChart) activeChart.close();
});

document.addEventListener('change', (event) => {
    const choice = event.target.closest('[data-note-color]');
    if (choice) choice.form.querySelector('[data-note-paper]').style.setProperty('--note-color', choice.dataset.noteColor);
});

const noteOverlay = document.querySelector('#note-overlay');
if (noteOverlay && typeof noteOverlay.showModal === 'function') {
    const board = document.querySelector('[data-notes-board]');
    const body = noteOverlay.querySelector('[data-note-body]');
    const status = noteOverlay.querySelector('[data-note-status]');
    const parser = new DOMParser();
    let opener;
    let opening;
    let saving = false;

    function announce(message = '') {
        status.textContent = message;
        status.hidden = !message;
    }

    function renderSheet(sheet) {
        body.replaceChildren(sheet);
        const heading = sheet.querySelector('h1');
        noteOverlay.setAttribute('aria-label', heading.textContent);
        const focus = sheet.querySelector('[role="alert"], input[name="title"], [data-note-close]') || heading;
        if (!focus.matches('a, button, input')) focus.tabIndex = -1;
        focus.focus();
    }

    async function openSheet(link) {
        opening?.abort();
        const pending = new AbortController();
        opening = pending;
        if (!noteOverlay.open) {
            opener = link;
            body.replaceChildren();
            noteOverlay.setAttribute('aria-label', 'Note');
            noteOverlay.showModal();
        }
        announce('Loading note…');
        try {
            const response = await fetch(link.href, { signal: pending.signal });
            const sheet = parser.parseFromString(await response.text(), 'text/html').querySelector('[data-note-sheet]');
            if (pending.signal.aborted) return;
            if (!response.ok || !sheet) throw new Error();
            announce();
            renderSheet(sheet);
        } catch {
            if (!pending.signal.aborted) announce('Could not open the note. Close this window and try again.');
        } finally {
            if (opening === pending) opening = null;
        }
    }

    function handleClick(event) {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        const close = event.target.closest('[data-note-close]');
        const link = event.target.closest('[data-note-open]');
        if (!close && !link) return;
        event.preventDefault();
        if (saving) return;
        if (close) noteOverlay.close();
        else openSheet(link);
    }

    noteOverlay.closest('.notes-workspace').addEventListener('click', handleClick);
    noteOverlay.addEventListener('cancel', (event) => {
        if (saving) event.preventDefault();
    });
    noteOverlay.addEventListener('close', () => {
        opening?.abort();
        const next = opener?.isConnected ? opener
            : [...board.querySelectorAll('[data-note-open]')].find((link) => link.href === opener?.href);
        (next || document.querySelector('.notes-heading .primary')).focus({ preventScroll: true });
    });

    noteOverlay.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (saving || opening) return;
        const form = event.target;
        const button = event.submitter;
        const payload = new FormData(form);
        saving = true;
        if (button) button.disabled = true;
        announce('Updating notes…');
        try {
            const response = await fetch(form.action, {
                method: 'POST',
                headers: { 'X-Notes-Overlay': '1' },
                body: payload,
            });
            const page = parser.parseFromString(await response.text(), 'text/html');
            const updated = page.querySelector('[data-notes-board]');
            const sheet = page.querySelector('[data-note-sheet]');
            if (response.ok && updated) {
                board.replaceChildren(...updated.childNodes);
                noteOverlay.close();
            } else if (response.status === 400 && sheet) {
                announce();
                renderSheet(sheet);
            } else {
                throw new Error();
            }
        } catch {
            announce('Could not update the notes. Close this window to check the grid before trying again.');
        } finally {
            saving = false;
            if (button) button.disabled = false;
        }
    });
}
