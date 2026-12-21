//! Pre-`dlopen` static binary inspection and FIPS 180-4 SHA-256 fingerprinting.
//!
//! Checks operate strictly on file bytes before `libloading::Library::new` is invoked.
//! To avoid false positives on valid stripped/non-standard binaries, only unambiguous
//! mismatches (wrong magic/architecture/filetype, or an export table that proves the
//! library only exports legacy `register` without `spacegate_plugin_abi_v1`) are rejected
//! before `dlopen`; unrecognized/stripped layouts degrade safely to `DeferredToLoader`.

use std::fs::File;
use std::io::Read;
use std::path::Path;

use spacegate_plugin_abi::{SG_ABI_ENTRY_SYMBOL, SG_LEGACY_RUST_REGISTER_SYMBOL};

/// Result of static symbol inspection prior to `dlopen`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StaticSymbolProbe {
    HasAbiV1Entry,
    LegacyRustRegisterOnly,
    MissingEntrySymbol,
    /// Binary layout lacks a parseable static symbol table (e.g. stripped section headers,
    /// universal Mach-O, or Windows PE); defer symbol lookup to `dlopen`.
    DeferredToLoader,
}

/// Static binary preflight result (size + SHA-256 + symbol presence).
#[derive(Debug, Clone)]
pub(crate) struct StaticPreflightInfo {
    pub file_size: u64,
    pub sha256_hex: String,
    pub probe: StaticSymbolProbe,
}

/// Reads and validates a candidate dynamic library file before `dlopen`.
pub(crate) fn preflight_library_file(path: &Path, max_file_bytes: Option<usize>) -> Result<StaticPreflightInfo, String> {
    let meta = std::fs::metadata(path).map_err(|err| format!("failed to stat {}: {err}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a regular file", path.display()));
    }
    let len = meta.len();
    if len == 0 {
        return Err(format!("{} is empty", path.display()));
    }
    if let Some(limit) = max_file_bytes {
        if len > limit as u64 {
            return Err(format!(
                "{} size ({len} bytes) exceeds configured dynamic library size limit ({limit} bytes)",
                path.display()
            ));
        }
    }

    let mut file = File::open(path).map_err(|err| format!("failed to open {}: {err}", path.display()))?;
    let mut bytes = Vec::with_capacity(len as usize);
    if let Some(limit) = max_file_bytes {
        file.by_ref()
            .take((limit as u64).saturating_add(1))
            .read_to_end(&mut bytes)
            .map_err(|err| format!("failed to read {}: {err}", path.display()))?;
        if bytes.len() > limit {
            return Err(format!(
                "{} grew past configured dynamic library size limit ({limit} bytes)",
                path.display()
            ));
        }
    } else {
        file.read_to_end(&mut bytes)
            .map_err(|err| format!("failed to read {}: {err}", path.display()))?;
    }

    let sha256 = sha256_hex(&bytes);
    let probe = inspect_platform_binary(&bytes)?;
    Ok(StaticPreflightInfo {
        file_size: bytes.len() as u64,
        sha256_hex: sha256,
        probe,
    })
}

fn inspect_platform_binary(bytes: &[u8]) -> Result<StaticSymbolProbe, String> {
    #[cfg(target_os = "linux")]
    {
        inspect_elf64_shared_object(bytes)
    }
    #[cfg(target_os = "macos")]
    {
        inspect_macho_dylib(bytes)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = bytes;
        Ok(StaticSymbolProbe::DeferredToLoader)
    }
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn inspect_elf64_shared_object(data: &[u8]) -> Result<StaticSymbolProbe, String> {
    if data.len() < 64 || &data[0..4] != b"\x7fELF" {
        return Err("file is not a valid ELF binary".to_string());
    }
    if data[4] != 2 {
        return Err(format!("unsupported ELF class {} (expected ELF64)", data[4]));
    }
    if data[5] != 1 {
        return Err(format!("unsupported ELF endianness {} (expected little-endian)", data[5]));
    }
    let e_type = read_u16_le(data, 16)?;
    if e_type != 3 {
        return Err(format!("ELF e_type={e_type} is not a shared object (ET_DYN=3)"));
    }
    let e_machine = read_u16_le(data, 18)?;
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    if e_machine != 62 {
        return Err(format!("ELF architecture mismatch: e_machine={e_machine} (expected x86_64=62)"));
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    if e_machine != 183 {
        return Err(format!("ELF architecture mismatch: e_machine={e_machine} (expected aarch64=183)"));
    }
    #[cfg(not(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
    let _ = e_machine;

    let e_shoff = read_u64_le(data, 40)? as usize;
    let e_shentsize = read_u16_le(data, 58)? as usize;
    let e_shnum = read_u16_le(data, 60)? as usize;
    // Valid stripped shared objects may omit section headers and rely solely on PT_DYNAMIC;
    // defer to `dlopen` rather than rejecting them as false positives.
    if e_shoff == 0 || e_shnum == 0 || e_shentsize < 64 {
        return Ok(StaticSymbolProbe::DeferredToLoader);
    }

    let mut has_v1 = false;
    let mut has_legacy = false;
    let mut saw_dynsym = false;

    for i in 0..e_shnum {
        let Some(sh_off) = i.checked_mul(e_shentsize).and_then(|o| e_shoff.checked_add(o)) else {
            return Ok(StaticSymbolProbe::DeferredToLoader);
        };
        if !matches!(sh_off.checked_add(64), Some(end) if end <= data.len()) {
            return Ok(StaticSymbolProbe::DeferredToLoader);
        }
        let sh_type = read_u32_le(data, sh_off + 4)?;
        if sh_type != 11 {
            continue;
        }
        saw_dynsym = true;
        let sym_offset = read_u64_le(data, sh_off + 24)? as usize;
        let sym_size = read_u64_le(data, sh_off + 32)? as usize;
        let sym_link = read_u32_le(data, sh_off + 40)? as usize;
        let sym_entsize = read_u64_le(data, sh_off + 56)? as usize;
        if sym_entsize < 24 || sym_link >= e_shnum {
            return Ok(StaticSymbolProbe::DeferredToLoader);
        }
        let Some(str_sh_off) = sym_link.checked_mul(e_shentsize).and_then(|o| e_shoff.checked_add(o)) else {
            return Ok(StaticSymbolProbe::DeferredToLoader);
        };
        if !matches!(str_sh_off.checked_add(64), Some(end) if end <= data.len()) {
            return Ok(StaticSymbolProbe::DeferredToLoader);
        }
        let str_offset = read_u64_le(data, str_sh_off + 24)? as usize;
        let str_size = read_u64_le(data, str_sh_off + 32)? as usize;
        let (Some(str_end), Some(sym_end)) = (str_offset.checked_add(str_size), sym_offset.checked_add(sym_size)) else {
            return Ok(StaticSymbolProbe::DeferredToLoader);
        };
        if str_end > data.len() || sym_end > data.len() {
            return Ok(StaticSymbolProbe::DeferredToLoader);
        }
        let strtab = &data[str_offset..str_end];
        let mut cursor = sym_offset;
        while cursor + sym_entsize <= sym_end {
            let st_name = read_u32_le(data, cursor)? as usize;
            let st_info = data[cursor + 4];
            let st_shndx = read_u16_le(data, cursor + 6)?;
            let bind = st_info >> 4;
            if st_shndx != 0 && (bind == 1 || bind == 2) && st_name < strtab.len() {
                let name = read_c_str(&strtab[st_name..]);
                if name == SG_ABI_ENTRY_SYMBOL {
                    has_v1 = true;
                } else if name == SG_LEGACY_RUST_REGISTER_SYMBOL {
                    has_legacy = true;
                }
            }
            cursor += sym_entsize;
        }
    }

    if !saw_dynsym {
        return Ok(StaticSymbolProbe::DeferredToLoader);
    }
    if has_v1 {
        Ok(StaticSymbolProbe::HasAbiV1Entry)
    } else if has_legacy {
        Ok(StaticSymbolProbe::LegacyRustRegisterOnly)
    } else {
        Ok(StaticSymbolProbe::MissingEntrySymbol)
    }
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn inspect_macho_dylib(data: &[u8]) -> Result<StaticSymbolProbe, String> {
    if data.len() < 32 {
        return Err("file is too small to be a Mach-O dynamic library".to_string());
    }
    let magic = read_u32_le(data, 0)?;
    if magic == 0xbeba_feca || magic == 0xbfba_feca {
        return Ok(StaticSymbolProbe::DeferredToLoader);
    }
    if magic != 0xfeed_facf {
        return Err(format!("file is not a valid 64-bit Mach-O binary (magic=0x{magic:08x})"));
    }
    let cputype = read_u32_le(data, 4)?;
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    if cputype != 0x0100_0007 {
        return Err(format!("Mach-O architecture mismatch: cputype=0x{cputype:x} (expected x86_64)"));
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    if cputype != 0x0100_000c {
        return Err(format!("Mach-O architecture mismatch: cputype=0x{cputype:x} (expected arm64)"));
    }
    #[cfg(not(all(target_os = "macos", any(target_arch = "x86_64", target_arch = "aarch64"))))]
    let _ = cputype;

    let filetype = read_u32_le(data, 12)?;
    if filetype != 6 && filetype != 8 {
        return Err(format!("Mach-O filetype={filetype} is not a dynamic library (MH_DYLIB=6)"));
    }
    let ncmds = read_u32_le(data, 16)? as usize;
    let sizeofcmds = read_u32_le(data, 20)? as usize;
    let header_size = 32usize;
    let Some(cmds_end) = header_size.checked_add(sizeofcmds) else {
        return Ok(StaticSymbolProbe::DeferredToLoader);
    };
    if cmds_end > data.len() {
        return Ok(StaticSymbolProbe::DeferredToLoader);
    }

    let mut has_v1 = false;
    let mut has_legacy = false;
    let mut saw_symtab = false;
    let mut offset = header_size;

    for _ in 0..ncmds {
        if offset + 8 > cmds_end {
            return Ok(StaticSymbolProbe::DeferredToLoader);
        }
        let cmd = read_u32_le(data, offset)?;
        let cmdsize = read_u32_le(data, offset + 4)? as usize;
        if cmdsize < 8 || offset + cmdsize > cmds_end {
            return Ok(StaticSymbolProbe::DeferredToLoader);
        }
        if cmd == 0x2 && cmdsize >= 24 {
            let symoff = read_u32_le(data, offset + 8)? as usize;
            let nsyms = read_u32_le(data, offset + 12)? as usize;
            let stroff = read_u32_le(data, offset + 16)? as usize;
            let strsize = read_u32_le(data, offset + 20)? as usize;
            if nsyms == 0 || strsize == 0 {
                offset += cmdsize;
                continue;
            }
            let Some(sym_bytes) = nsyms.checked_mul(16) else {
                return Ok(StaticSymbolProbe::DeferredToLoader);
            };
            let (Some(sym_end), Some(str_end)) = (symoff.checked_add(sym_bytes), stroff.checked_add(strsize)) else {
                return Ok(StaticSymbolProbe::DeferredToLoader);
            };
            if sym_end > data.len() || str_end > data.len() {
                return Ok(StaticSymbolProbe::DeferredToLoader);
            }
            saw_symtab = true;
            let strtab = &data[stroff..str_end];
            for idx in 0..nsyms {
                let entry_off = symoff + idx * 16;
                let n_strx = read_u32_le(data, entry_off)? as usize;
                let n_type = data[entry_off + 4];
                let is_stab = (n_type & 0xe0) != 0;
                let is_ext = (n_type & 0x01) != 0;
                let sym_type = n_type & 0x0e;
                if !is_stab && is_ext && sym_type == 0x0e && n_strx < strtab.len() {
                    let raw = read_c_str(&strtab[n_strx..]);
                    let trimmed = raw.strip_prefix(b"_").unwrap_or(raw);
                    if trimmed == SG_ABI_ENTRY_SYMBOL {
                        has_v1 = true;
                    } else if trimmed == SG_LEGACY_RUST_REGISTER_SYMBOL {
                        has_legacy = true;
                    }
                }
            }
        }
        offset += cmdsize;
    }

    if !saw_symtab {
        return Ok(StaticSymbolProbe::DeferredToLoader);
    }
    if has_v1 {
        Ok(StaticSymbolProbe::HasAbiV1Entry)
    } else if has_legacy {
        Ok(StaticSymbolProbe::LegacyRustRegisterOnly)
    } else {
        Ok(StaticSymbolProbe::MissingEntrySymbol)
    }
}

fn read_c_str(slice: &[u8]) -> &[u8] {
    let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
    &slice[..end]
}

#[cfg(any(target_os = "linux", test))]
fn read_u16_le(data: &[u8], off: usize) -> Result<u16, String> {
    let slice = data.get(off..off + 2).ok_or("unexpected EOF reading u16")?;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_le(data: &[u8], off: usize) -> Result<u32, String> {
    let slice = data.get(off..off + 4).ok_or("unexpected EOF reading u32")?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

#[cfg(any(target_os = "linux", test))]
fn read_u64_le(data: &[u8], off: usize) -> Result<u64, String> {
    let slice = data.get(off..off + 8).ok_or("unexpected EOF reading u64")?;
    Ok(u64::from_le_bytes([
        slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
    ]))
}

/// Pure-Rust FIPS 180-4 SHA-256 hex digest (zero extra crate dependencies).
pub(crate) fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity((data.len() + 9 + 63) & !63);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 64];
    for chunk in padded.chunks_exact(64) {
        for (i, word) in w[..16].iter_mut().enumerate() {
            let off = i * 4;
            *word = u32::from_be_bytes([chunk[off], chunk[off + 1], chunk[off + 2], chunk[off + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = String::with_capacity(64);
    for word in h {
        use std::fmt::Write;
        let _ = write!(&mut out, "{word:08x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_standard_fips_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn elf64_preflight_rejects_non_elf_and_defers_sectionless_elf() {
        assert!(inspect_elf64_shared_object(b"not an elf").is_err());

        // Valid minimal ELF64 ET_DYN header with e_shoff=0 (section headers stripped)
        // must degrade to DeferredToLoader instead of false-positive rejection.
        let mut elf = [0u8; 64];
        elf[0..4].copy_from_slice(b"\x7fELF");
        elf[4] = 2; // ELFCLASS64
        elf[5] = 1; // ELFDATA2LSB
        elf[16..18].copy_from_slice(&3u16.to_le_bytes()); // ET_DYN
        elf[18..20].copy_from_slice(&62u16.to_le_bytes()); // x86_64
        assert_eq!(inspect_elf64_shared_object(&elf).expect("sectionless ELF should defer"), StaticSymbolProbe::DeferredToLoader);
    }
}
