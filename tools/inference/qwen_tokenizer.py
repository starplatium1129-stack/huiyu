"""Local Qwen tokenizers shared by the Anima and MOSS image workers."""
import hashlib
import json


ANIMA_CONFIG = "b0af17a39a4e6b6bc7d4523534668cbb8ffa2669ace1f1d7a3dd47c640411602"
EXPORTS = {
    11423189: (ANIMA_CONFIG, "45dbe18236d2648841f2da3a36e67d6958e980405aece18d7fe16542eb6d9483"),
    11422924: (ANIMA_CONFIG, "476870a1f2fb6f6a2759a6ede2383bf9d5d738f17844563b65c91965b722ae09"),
    19989325: ("bee8eba30f0eb4af73c0fe2cd06d0f89b657d7819941c438157ec42f7c80ea87",
               "06b9509352d2af50381ab2247e083b80d32d5c0aba91c272ca9ff729b6a0e523"),
}


def load(cls, folder):
    # These exact exports store all added tokens before the normalizer.
    # Supply just that header and leave the BPE and special-token setup to HF.
    opts = dict(local_files_only=True, trust_remote_code=False)
    path = folder / "tokenizer.json"
    if path.is_file() and not any((folder / name).exists() for name in ("added_tokens.json", "special_tokens_map.json")):
        size = path.stat().st_size
        expected = EXPORTS.get(size)
        config = folder / "tokenizer_config.json"
        if (expected and config.is_file() and config.stat().st_size <= 64 * 1024
                and hashlib.sha256(config.read_bytes()).hexdigest() == expected[0]):
            with path.open("rb") as stream:
                source = stream.read(size + 1)
            if hashlib.sha256(source).hexdigest() == expected[1]:
                header = json.loads(source[:source.index(b',\n  "normalizer":')] + b"}")
                opts["added_tokens_decoder"] = {token.pop("id"): token for token in header["added_tokens"]}
            del source
    return cls.from_pretrained(str(folder), **opts)
