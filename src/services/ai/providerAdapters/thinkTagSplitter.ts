/**
 * Sépare le texte normal du raisonnement entouré de `<think>...</think>`, tel qu'émis inline par
 * les modèles "raisonneurs" qui n'ont pas de champ d'API dédié (DeepSeek-R1, QwQ, Mistral Magistral)
 * — contrairement à Gemini, qui expose `part.thought` séparément (cf. gemini.ts).
 *
 * Fonctionne chunk par chunk, en conservant juste assez de texte en réserve pour ne jamais couper
 * une balise à cheval sur deux chunks (ex: "...<thi" + "nk>...").
 */
export class ThinkTagSplitter {
    private carry = '';
    private inThinking = false;

    push(chunk: string): { text: string; thinking: string } {
        let buf = this.carry + chunk;
        this.carry = '';
        let text = '';
        let thinking = '';

        while (true) {
            const tag = this.inThinking ? '</think>' : '<think>';
            const at = buf.indexOf(tag);

            if (at === -1) {
                const keep = tailPrefixLength(buf, tag);
                const safe = buf.slice(0, buf.length - keep);
                if (this.inThinking) thinking += safe;
                else text += safe;
                this.carry = buf.slice(buf.length - keep);
                return { text, thinking };
            }

            const before = buf.slice(0, at);
            if (this.inThinking) thinking += before;
            else text += before;

            buf = buf.slice(at + tag.length);
            this.inThinking = !this.inThinking;
        }
    }
}

/** Plus long suffixe de `s` qui est aussi un préfixe (strict) de `tag` — 0 si aucun. */
function tailPrefixLength(s: string, tag: string): number {
    const max = Math.min(s.length, tag.length - 1);
    for (let len = max; len > 0; len--) {
        if (tag.startsWith(s.slice(s.length - len))) return len;
    }
    return 0;
}
