import asyncio
import re
import sys
import edge_tts

VOICES = {
    "andrew": "en-US-AndrewMultilingualNeural",
    "emma": "en-US-EmmaMultilingualNeural",
    "dmitry": "ru-RU-DmitryNeural",
    "svetlana": "ru-RU-SvetlanaNeural",
    "sardor": "uz-UZ-SardorNeural",
    "madina": "uz-UZ-MadinaNeural",
}

STYLES = {
    "studio": ("+0%", "+0Hz"),
    "tiktok": ("+12%", "+1Hz"),
    "cinema": ("-7%", "-6Hz"),
    "calm": ("-9%", "-2Hz"),
    "voice": ("+2%", "+0Hz"),
}


def humanize_text(raw: str) -> str:
    txt = raw.strip()
    # Remove markdown formatting characters that TTS might awkwardly pause on
    txt = re.sub(r"[*_`~#<>|]+", " ", txt)
    # Collapse excessive newlines into natural sentence pauses
    txt = re.sub(r"\n{2,}", ". ", txt)
    txt = re.sub(r"\n+", ", ", txt)
    # Normalize spaces
    txt = re.sub(r"\s+", " ", txt).strip()
    return txt


async def synthesize(text: str, voice_key: str, style_key: str, out_path: str):
    voice = VOICES.get(voice_key, VOICES["andrew"])
    rate, pitch = STYLES.get(style_key, STYLES["studio"])

    last_err = None
    for attempt in range(2):
        try:
            comm = edge_tts.Communicate(text=text, voice=voice, rate=rate, pitch=pitch)
            await comm.save(out_path)
            return "edge-tts"
        except Exception as exc:
            last_err = exc
            if attempt == 0:
                await asyncio.sleep(0.8)

    # Fallback to gTTS only if edge-tts is temporarily unreachable
    try:
        from gtts import gTTS
        lang = "ru" if any("а" <= ch.lower() <= "я" or ch.lower() == "ё" for ch in text) else "en"
        gTTS(text=text, lang=lang, slow=(style_key == "calm")).save(out_path)
        return "gtts-fallback"
    except Exception:
        raise last_err


def main():
    if len(sys.argv) < 5:
        print("Usage: tts_worker.py <voice_key> <style_key> <text_file> <out_mp3>", file=sys.stderr)
        sys.exit(1)

    voice_key, style_key, txt_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
    with open(txt_path, "r", encoding="utf-8") as f:
        raw_text = f.read()

    clean_text = humanize_text(raw_text)
    if not clean_text:
        raise ValueError("Пустой текст для озвучки")

    engine = asyncio.run(synthesize(clean_text, voice_key, style_key, out_path))
    print("OK", engine)


if __name__ == "__main__":
    main()
