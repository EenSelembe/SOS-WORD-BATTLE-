
import {firebaseConfig} from './firebase-config.js';

import {
    initializeApp
} from 'https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js';

import {
    getAuth,
    signInAnonymously,
    onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js';

import {
    getFirestore,
    doc,
    collection,
    onSnapshot,
    runTransaction,
    setDoc,
    deleteDoc,
    getDocFromServer,
    serverTimestamp
} from 'https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js';

import {
    TURN_MS,
    initial,
    nameOf,
    precheck,
    apply,
    timeout,
    lookup
} from './engine.js';

const $ = id => document.getElementById(id);

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const auth = getAuth(app);

let uid = '';
let code = '';
let state = null;
let unsub = null;
let unreq = null;
let busy = false;
let hostBusy = false;
let queue = new Map();
let pending = null;
let lastRound = -1;
let serverReady = false;
let epoch = 0;

const room = c =>
    doc(db, 'wordRooms', c);

const req = (c, id) =>
    doc(db, 'wordRooms', c, 'requests', id);

const show = (id, yes) =>
    $(id).hidden = !yes;

function message(s = '', error = false) {
    $('message').textContent = s;
    $('message').className = error ? 'error' : '';
}

function storage(key, value) {
    try {
        if (value === undefined)
            return localStorage.getItem(key);

        if (value === null)
            localStorage.removeItem(key);
        else
            localStorage.setItem(key, value);
    } catch {}

    return null;
}

// KELUAR ROOM

function exit() {

    epoch++;

    unsub?.();
    unreq?.();

    unsub = unreq = null;

    queue.clear();

    if (pending) {
        clearTimeout(pending.timer);
        pending.reject(Error('Room ditutup.'));
        pending = null;
    }

    state = null;
    code = '';
    lastRound = -1;
    serverReady = false;

    storage('sosRoom', null);

    show('game', false);
    show('lobby', true);

    render();
}

// MENDENGARKAN DATA ROOM

function listen(c) {

    unsub?.();
    unreq?.();

    unreq = null;
    queue.clear();

    epoch++;
    code = c;
    state = null;
    serverReady = false;
    lastRound = -1;

    $('roomCode').textContent = c;

    show('lobby', false);
    show('game', true);

    unsub = onSnapshot(
        room(c),
        {includeMetadataChanges: true},

        s => {

            if (!s.exists()) {
                if (!s.metadata.fromCache) {
                    exit();
                    message(
                        'Room tidak ditemukan atau sudah ditutup.',
                        true
                    );
                }
                return;
            }

            state = s.data();

            serverReady = !s.metadata.fromCache;

            const ack = pending &&
                state.acks?.find(a =>
                    a.uid === uid &&
                    a.id === pending.id
                );

            if (ack) {

                const p = pending;
                pending = null;

                clearTimeout(p.timer);

                ack.ok
                    ? p.resolve(ack.message)
                    : p.reject(Error(ack.message));
            }

            if (state.members.includes(uid)) {
                storage('sosRoom', c);
            }

            if (state.host === uid && !unreq) {

                unreq = onSnapshot(

                    collection(room(c), 'requests'),

                    {includeMetadataChanges: true},

                    ss => {

                        queue = new Map(
                            ss.docs.filter(d =>
                                !d.metadata.hasPendingWrites &&
                                d.data().sentAt
                            ).map(d => [
                                d.id,
                                d.data()
                            ])
                        );

                        drain();
                    },

                    e => message(
                        'Host tidak dapat membaca permintaan: '
                        + e.message,
                        true
                    )

                );
            }

            render();

        },

        e => {
            exit();
            message(
                'Tidak dapat membuka room: ' + e.message,
                true
            );
        }
    );
}

// PERMINTAAN PEMAIN

async function request(action, extra = {}) {

    if (pending)
        throw Error('Tunggu permintaan sebelumnya.');

    const c = code;
    const id = crypto.randomUUID();

    let waiter = new Promise((resolve, reject) => {

        const timer = setTimeout(() => {

            if (pending?.id === id) {

                pending = null;

                reject(Error(
                    'Host belum merespons. Coba lagi atau keluar room.'
                ));
            }

        }, 25000);

        pending = {
            id,
            resolve,
            reject,
            timer
        };
    });

    waiter.catch(() => {});

    try {

        await setDoc(req(c, uid), {
            id,
            action,
            ...extra,
            sentAt: serverTimestamp()
        });

    } catch (e) {

        if (pending?.id === id) {
            clearTimeout(pending.timer);
            pending = null;
        }

        throw e;
    }

    return waiter;
}

// PROSES PERMINTAAN OLEH HOST

async function process(c, id, q) {

    let langs = [];
    let error = '';

    if (q.action === 'submit') {

        try {

            const snap = await getDocFromServer(room(c));
            const word = precheck(snap.data(), id, q);

            langs = await lookup(word);

        } catch (e) {
            error = e.message;
        }
    }

    await runTransaction(db, async tx => {

        const rs = await tx.get(room(c));
        const qs = await tx.get(req(c, id));

        if (
            !rs.exists() ||
            !qs.exists() ||
            qs.data().id !== q.id
        ) return;

        const r = rs.data();

        if (r.host !== uid) return;

        let ok = false;
        let result;

        try {

            if (error) throw Error(error);

            result = apply(
                r,
                id,
                qs.data(),
                Date.now(),
                langs
            );

            ok = true;

        } catch (e) {
            result = e.message;
        }

        r.acks = [
            ...(r.acks || []).filter(a => a.uid !== id),
            {
                uid: id,
                id: typeof q.id === 'string'
                    ? q.id.slice(0, 80)
                    : '',
                ok,
                message: String(result).slice(0, 200)
            }
        ].slice(-40);

        r.updatedAt = Date.now();

        tx.set(room(c), r);
        tx.delete(req(c, id));

    });
}

async function drain() {

    if (
        hostBusy ||
        state?.host !== uid ||
        !serverReady ||
        !queue.size
    ) return;

    hostBusy = true;

    const c = code;
    const e = epoch;

    try {

        while (e === epoch && queue.size) {

            const [id, q] = [...queue.entries()]
                .sort((a, b) =>
                    a[1].sentAt.toMillis() -
                    b[1].sentAt.toMillis()
                )[0];

            queue.delete(id);

            await process(c, id, q);
        }

    } catch (err) {

        message('Host: ' + err.message, true);

    } finally {
        hostBusy = false;
    }
}

// TIMER HABIS

async function handleTimeout() {

    if (
        hostBusy ||
        queue.size ||
        !serverReady ||
        state?.host !== uid ||
        state.status !== 'playing' ||
        Date.now() < state.deadline + 1500
    ) return;

    hostBusy = true;

    const c = code;

    try {

        await runTransaction(db, async tx => {

            const snap = await tx.get(room(c));

            if (!snap.exists()) return;

            const r = snap.data();

            if (
                r.host === uid &&
                timeout(r, Date.now() - 1500)
            ) {

                if (r.status === 'playing')
                    r.deadline += 1500;

                r.updatedAt = Date.now();

                tx.set(room(c), r);
            }
        });

    } catch (e) {

        message('Timer host: ' + e.message, true);

    } finally {

        hostBusy = false;
        drain();
    }
}

async function guarded(fn) {

    if (busy) return;

    busy = true;
    render();

    try {

        await fn();

    } catch (e) {

        message(
            e.message || 'Terjadi kesalahan.',
            true
        );

    } finally {

        busy = false;
        render();
    }
}

// TAMPILAN GAME

function render() {

    for (const id of ['create', 'join']) {
        $(id).disabled = busy || !uid;
    }

    $('leave').disabled = busy;

    if (!state) return;

    const r = state;
    const mine = r.turn === uid;
    const member = r.members.includes(uid);

    show('waiting', r.status === 'waiting');
    show('playing', r.status === 'playing');
    show('finished', r.status === 'finished');
    show('historyPanel', r.history.length > 0);

    $('connection').textContent =
        !serverReady
        ? 'Koneksi Firestore terputus / menyambung ulang.'
        : r.host === uid
        ? 'Kamu host. Jangan tutup game selama pertandingan.'
        : 'Host harus tetap membuka game.';

    $('start').disabled =
        busy ||
        !serverReady ||
        r.host !== uid ||
        r.players.length < 2;

    $('start').textContent =
        r.host === uid
        ? 'MULAI GAME'
        : 'MENUNGGU HOST';

    $('leave').textContent =
        r.host === uid
        ? 'TUTUP ROOM'
        : 'KELUAR ROOM';

    $('players').replaceChildren();

    for (const p of r.players) {

        const el = document.createElement('div');

        el.className =
            'player' +
            (
                r.status === 'playing' &&
                r.turn === p.uid
                ? ' active'
                : ''
            ) +
            (!p.alive ? ' out' : '');

        const name = document.createElement('span');

        name.textContent =
            p.name +
            (p.uid === uid ? ' (Kamu)' : '') +
            (p.uid === r.host ? ' ★' : '') +
            (!p.alive ? ' • Gugur' : '');

        const score = document.createElement('b');

        score.textContent = p.score + ' poin';

        el.append(name, score);

        $('players').append(el);
    }

    // SAAT BERMAIN

    if (r.status === 'playing') {

        $('turnLabel').textContent =
            mine
            ? 'GILIRAN KAMU'
            : 'Giliran ' +
                (
                    r.players.find(p =>
                        p.uid === r.turn
                    )?.name || ''
                );

        $('lastWord').textContent =
            r.word.toUpperCase();

        $('prefix').textContent =
            r.prefix.toUpperCase();

        $('notice').textContent = r.notice;

        if (lastRound !== r.round) {

            lastRound = r.round;
            $('word').value = '';
        }

        $('word').disabled =
            !mine ||
            busy ||
            !member ||
            !serverReady;

        $('submit').disabled =
            !mine ||
            busy ||
            !member ||
            !serverReady ||
            Date.now() >= r.deadline;
    }

    // PERTANDINGAN SELESAI

    if (r.status === 'finished') {

        $('winner').textContent =
            r.winner
            ? (
                r.players.find(p =>
                    p.uid === r.winner
                )?.name || 'Pemain'
            ) + ' MENANG!'
            : 'Tidak ada pemenang';

        const isHost = r.host === uid;

        const count = r.players.filter(p =>
            r.members.includes(p.uid)
        ).length;

        show('restart', isHost);
        show('backRoom', isHost);

        $('restart').disabled =
            busy ||
            !serverReady ||
            count < 2;

        $('backRoom').disabled =
            busy ||
            !serverReady;

        $('rematchNote').textContent =
            isHost
            ? (
                count < 2
                ? 'Minimal dua pemain. Kembali ke lobi untuk mengundang teman.'
                : 'Main lagi dengan pemain yang masih berada di room.'
            )
            : 'Menunggu host memulai pertandingan berikutnya.';
    }

    // RIWAYAT KATA

    $('history').replaceChildren();

    for (const item of [...r.history].reverse()) {

        const el = document.createElement('div');

        el.className = 'entry';

        const w = document.createElement('b');

        w.textContent = item.word.toUpperCase();

        const meta = document.createElement('small');

        meta.textContent =
            item.name + ' • ' + item.language;

        el.append(w, meta);

        $('history').append(el);
    }

    tick();
}

// TIMER REALTIME

function tick() {

    if (state?.status === 'playing') {

        const left = Math.max(
            0,
            state.deadline - Date.now()
        );

        $('timer').textContent =
            Math.ceil(left / 1000) + 's';

        $('bar').style.width =
            Math.min(
                100,
                left / TURN_MS * 100
            ) + '%';

        if (left === 0) {

            $('submit').disabled = true;

            if (state.host === uid)
                handleTimeout();
        }
    }

    if (queue.size && !hostBusy)
        drain();
}

// LOGIN ANONYMOUS

onAuthStateChanged(auth, async user => {

    if (!user) {

        try {

            await signInAnonymously(auth);

        } catch (e) {

            message(
                'Login gagal: ' + e.message,
                true
            );
        }

        return;
    }

    uid = user.uid;

    render();

    const saved = storage('sosRoom');

    if (saved) {

        try {

            const s = await getDocFromServer(room(saved));

            if (
                s.exists() &&
                s.data().members.includes(uid)
            ) {
                listen(saved);
            } else {
                storage('sosRoom', null);
            }

        } catch (e) {

            message(
                'Room lama tidak dapat dibuka: '
                + e.message,
                true
            );
        }
    }
});

$('name').value = storage('sosName') || '';

// BUAT ROOM

$('create').onclick = () => guarded(async () => {

    message();

    const name = nameOf($('name').value);

    storage('sosName', name);

    const chars =
        'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

    for (let i = 0; i < 8; i++) {

        const c = Array.from(
            crypto.getRandomValues(new Uint8Array(6)),
            x => chars[x % chars.length]
        ).join('');

        const made = await runTransaction(
            db,
            async tx => {

                const s = await tx.get(room(c));

                if (s.exists()) return false;

                tx.set(
                    room(c),
                    initial(uid, name)
                );

                return true;
            }
        );

        if (made) {

            listen(c);
            return;
        }
    }

    throw Error('Gagal membuat kode room.');
});

// GABUNG ROOM

$('join').onclick = () => guarded(async () => {

    message();

    const name = nameOf($('name').value);

    const c = $('code').value
        .trim()
        .toUpperCase();

    if (!/^[A-Z0-9]{6}$/.test(c))
        throw Error('Kode room harus 6 karakter.');

    storage('sosName', name);

    const snap = await getDocFromServer(room(c));

    if (!snap.exists())
        throw Error('Room tidak ditemukan.');

    const r = snap.data();

    if (r.members.includes(uid)) {

        listen(c);
        return;
    }

    if (
        r.status !== 'waiting' ||
        r.players.length >= 10
    ) {
        throw Error('Room penuh atau sudah dimulai.');
    }

    listen(c);

    try {

        message('Menunggu host menerima pemain...');

        message(
            await request('join', {name})
        );

    } catch (e) {

        exit();
        throw e;
    }
});

// MULAI GAME

$('start').onclick = () => guarded(async () => {

    message(await request('start'));

});

// MAIN LAGI

$('restart').onclick = () => guarded(async () => {

    message(await request('restart'));

});

// KEMBALI KE LOBI ROOM

$('backRoom').onclick = () => guarded(async () => {

    message(await request('backRoom'));

});

// KIRIM KATA

$('wordForm').onsubmit = e => {

    e.preventDefault();

    if (
        state?.turn !== uid ||
        Date.now() >= state.deadline
    ) return;

    guarded(async () => {

        const word = $('word').value;
        const round = state.round;

        message('Memeriksa kamus...');

        message(
            await request('submit', {
                word,
                round
            })
        );

    });
};

// KELUAR ROOM

$('leave').onclick = () => guarded(async () => {

    if (!state) {

        exit();
        return;
    }

    if (state.host === uid) {

        if (!confirm(
            'Tutup room untuk semua pemain?'
        )) return;

        await deleteDoc(room(code));

    } else if (state.members.includes(uid)) {

        try {

            await request('leave');

        } catch (e) {

            if (!confirm(
                e.message +
                ' Keluar dari tampilan saja?'
            )) throw e;
        }
    }

    exit();

    message('Keluar room.');
});

// SALIN KODE ROOM

$('copy').onclick = async () => {

    try {

        await navigator.clipboard.writeText(code);

        message('Kode disalin.');

    } catch {

        message('Kode room: ' + code);
    }
};

render();

setInterval(tick, 250);
 
