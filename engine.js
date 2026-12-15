
// DURASI PER GILIRAN

export const TURN_MS = 15000;

// NORMALISASI KATA

export const norm = s =>
    String(s ?? '')
        .normalize('NFC')
        .toLowerCase()
        .trim();

export const fold = s =>
    norm(s)
        .normalize('NFD')
        .replace(/\p{M}/gu, '');

export const tail = s =>
    Array.from(fold(s))
        .slice(-2)
        .join('');

export const validWord = s =>
    /^[\p{Script=Latin}][\p{Script=Latin}\p{M}]{1,39}$/u.test(s)
    && Array.from(fold(s)).length >= 2;

// VALIDASI NAMA

export function nameOf(s) {

    s = String(s ?? '').trim();

    if (s.length < 2 || s.length > 24)
        throw Error('Nama harus 2–24 karakter.');

    return s;
}

// DATA AWAL ROOM

export function initial(uid, name) {

    return {

        host: uid,

        members: [uid],

        players: [
            {
                uid,
                name: nameOf(name),
                score: 0,
                alive: true
            }
        ],

        status: 'waiting',

        word: '',
        prefix: '',
        turn: null,
        deadline: 0,
        round: 0,
        used: [],
        history: [],
        winner: null,

        notice: 'Menunggu pemain',

        acks: [],

        updatedAt: Date.now()
    };
}

// SELESAI PERTANDINGAN

export function finish(r) {

    const active = r.players.filter(p => p.alive);

    r.status = 'finished';

    r.winner = active
        .sort((a, b) => b.score - a.score)[0]
        ?.uid ?? null;

    r.deadline = 0;
    r.turn = null;
}

// GANTI GILIRAN

export function advance(r, now) {

    if (
        r.players.filter(p => p.alive).length <= 1
    ) {

        finish(r);
        return;
    }

    const idx = r.players.findIndex(
        p => p.uid === r.turn
    );

    for (let i = 1; i <= r.players.length; i++) {

        const p = r.players[
            (idx + i) % r.players.length
        ];

        if (p.alive) {

            r.turn = p.uid;
            break;
        }
    }

    r.round++;

    r.deadline = now + TURN_MS;
}

// ELIMINASI SAAT WAKTU HABIS

export function timeout(r, now) {

    if (
        r.status !== 'playing' ||
        now < r.deadline
    ) return false;

    const p = r.players.find(
        p => p.uid === r.turn
    );

    p.alive = false;

    r.notice = p.name + ' kehabisan waktu.';

    advance(r, now);

    return true;
}

// VALIDASI SEBELUM CEK KAMUS

export function precheck(r, id, q) {

    if (
        r.status !== 'playing' ||
        r.turn !== id ||
        r.round !== q.round
    ) {
        throw Error('Giliran sudah berakhir.');
    }

    if (
        !q.sentAt ||
        q.sentAt.toMillis() > r.deadline
    ) {
        throw Error('Waktu habis.');
    }

    const word = norm(q.word);

    if (!validWord(word)) {

        throw Error(
            'Masukkan satu kata Latin, 2–40 huruf.'
        );
    }

    if (!fold(word).startsWith(r.prefix)) {

        throw Error(
            'Kata harus diawali ' +
            r.prefix.toUpperCase()
        );
    }

    if (r.used.includes(fold(word))) {

        throw Error('Kata sudah digunakan.');
    }

    return word;
}

// LOGIKA UTAMA GAME

export function apply(r, id, q, now, langs = []) {

    // PEMAIN BERGABUNG

    if (q.action === 'join') {

        if (r.members.includes(id))
            return 'Sudah bergabung.';

        if (
            r.status !== 'waiting' ||
            r.players.length >= 10
        ) {
            throw Error(
                'Room penuh atau sudah dimulai.'
            );
        }

        r.players.push({

            uid: id,
            name: nameOf(q.name),
            score: 0,
            alive: true

        });

        r.members.push(id);

        return 'Berhasil bergabung.';
    }

    if (!r.members.includes(id))
        throw Error('Bukan anggota room.');

    // MULAI GAME / MAIN LAGI / KEMBALI KE LOBI

    if (
        q.action === 'start' ||
        q.action === 'restart' ||
        q.action === 'backRoom'
    ) {

        const expected =
            q.action === 'start'
            ? 'waiting'
            : 'finished';

        if (
            id !== r.host ||
            r.status !== expected
        ) {

            throw Error(
                'Hanya host yang bisa memulai ulang atau membuka lobi.'
            );
        }

        const remaining = r.players.filter(
            p => r.members.includes(p.uid)
        );

        if (
            q.action !== 'backRoom' &&
            remaining.length < 2
        ) {

            throw Error(
                'Minimal dua pemain. Kembali ke lobi untuk mengundang teman.'
            );
        }

        // HIDUPKAN KEMBALI SEMUA PEMAIN

        r.players = remaining.map(p => ({

            ...p,

            score: 0,

            alive: true

        }));

        // RESET SELURUH DATA PERTANDINGAN

        r.round = (r.round || 0) + 1;

        r.used = [];
        r.history = [];
        r.winner = null;
        r.word = '';
        r.prefix = '';
        r.turn = null;
        r.deadline = 0;

        // KEMBALI KE LOBI

        if (q.action === 'backRoom') {

            r.status = 'waiting';

            r.notice = 'Menunggu pemain';

            return 'Lobi room dibuka kembali.';
        }

        // PILIH KATA AWAL ACAK

        const starters = [

            'makan',
            'buku',
            'rumah',
            'animal',
            'water',
            'music',
            'teman',
            'pohon'

        ];

        r.word = starters[
            Math.floor(
                Math.random() * starters.length
            )
        ];

        r.status = 'playing';

        r.prefix = tail(r.word);

        r.turn = r.players[0].uid;

        r.deadline = now + TURN_MS;

        r.used = [fold(r.word)];

        r.history = [

            {
                word: r.word,
                name: 'Sistem',
                language: 'Kata awal'
            }

        ];

        r.notice = 'Pertandingan dimulai!';

        return q.action === 'restart'
            ? 'Pertandingan baru dimulai.'
            : 'Game dimulai.';
    }

    // PEMAIN MENGIRIM KATA

    if (q.action === 'submit') {

        const word = precheck(r, id, q);

        if (!langs.length) {

            throw Error(
                'Kata tidak ditemukan dalam kamus.'
            );
        }

        const p = r.players.find(
            p => p.uid === id
        );

        p.score += 10;

        r.word = word;

        r.prefix = tail(word);

        r.used.push(fold(word));

        r.history.push({

            word,

            name: p.name,

            language: langs.join(', ')

        });

        r.history = r.history.slice(-40);

        r.notice =
            p.name + ' mendapat 10 poin!';

        if (r.used.length >= 500) {

            finish(r);

        } else {

            advance(r, now);
        }

        return 'Kata benar! +10 poin';
    }

    // PEMAIN KELUAR ROOM

    if (q.action === 'leave') {

        if (id === r.host)
            throw Error('Host harus menutup room.');

        const p = r.players.find(
            p => p.uid === id
        );

        r.members = r.members.filter(
            x => x !== id
        );

        if (r.status === 'waiting') {

            r.players = r.players.filter(
                x => x.uid !== id
            );

        } else if (
            r.status === 'playing' &&
            p?.alive
        ) {

            p.alive = false;

            r.notice = p.name + ' keluar.';

            if (
                r.turn === id ||
                r.players.filter(
                    x => x.alive
                ).length <= 1
            ) {

                advance(r, now);
            }
        }

        return 'Keluar room.';
    }

    throw Error('Aksi tidak dikenal.');
}

// JENIS KATA YANG DIPERBOLEHKAN

const POS = /^(Noun|Verb|Adjective|Adverb|Pronoun|Preposition|Postposition|Conjunction|Interjection|Numeral|Determiner|Article|Particle|Participle|Classifier|Contraction|Auxiliary verb|Predicative|Adposition|Ideophone)$/i;

// DETEKSI BAHASA

export function extractLanguages(json, word) {

    if (json.error?.code === 'missingtitle')
        return [];

    if (
        json.error ||
        !Array.isArray(json.parse?.sections)
    ) {

        throw Error(
            'Kamus sedang tidak tersedia.'
        );
    }

    if (norm(json.parse.title) !== word)
        return [];

    let lang = '';

    const found = new Set();

    for (const s of json.parse.sections) {

        const title = String(s.line)
            .replace(/<[^>]*>/g, '');

        if (Number(s.level) === 2) {

            lang = title;

        } else if (
            lang &&
            POS.test(title)
        ) {

            found.add(lang);
        }
    }

    return [...found].slice(0, 15);
}

// VALIDASI KAMUS WIKTIONARY

export async function lookup(word) {

    const controller = new AbortController();

    const timer = setTimeout(

        () => controller.abort(),

        6500

    );

    try {

        for (
            const page of new Set([
                word,
                word[0].toUpperCase() +
                word.slice(1)
            ])
        ) {

            const url =
                'https://en.wiktionary.org/w/api.php?' +

                new URLSearchParams({

                    action: 'parse',

                    page,

                    prop: 'sections',

                    format: 'json',

                    formatversion: '2',

                    redirects: '1',

                    origin: '*'

                });

            const res = await fetch(url, {

                signal: controller.signal,

                credentials: 'omit'

            });

            if (!res.ok)
                throw Error();

            const langs = extractLanguages(

                await res.json(),

                word

            );

            if (langs.length)
                return langs;
        }

        return [];

    } catch {

        throw Error(
            'Kamus sedang tidak tersedia. Coba lagi.'
        );

    } finally {

        clearTimeout(timer);
    }
}
 
