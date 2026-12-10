const clock = document.querySelector('#live-time');
const date = document.querySelector('#live-date');

if (clock && date) {
    const timeFormat = new Intl.DateTimeFormat(undefined, {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    const dateFormat = new Intl.DateTimeFormat(undefined, {
        weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
    });
    const localDateFormat = new Intl.DateTimeFormat('sv-SE', {
        year: 'numeric', month: '2-digit', day: '2-digit',
    });
    const localTimeFormat = new Intl.DateTimeFormat('sv-SE', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });

    function updateClock() {
        const now = new Date();
        clock.textContent = timeFormat.format(now);
        clock.dateTime = localTimeFormat.format(now);
        date.textContent = dateFormat.format(now);
        date.dateTime = localDateFormat.format(now);
    }

    updateClock();
    setInterval(updateClock, 1000);
}

const createDialog = document.querySelector('#create-dialog');
if (createDialog) {
    document.querySelector('#open-create').addEventListener('click', () => createDialog.showModal());
    document.querySelector('#close-create').addEventListener('click', () => createDialog.close());
}
