//! Reads recognized character pose PNG files from a user-selected directory via native dialog.
//!
//! Security & design guarantees:
//! - Only reads top-level regular files matching the 9 canonical pose PNG names (case-insensitive).
//! - Rejects symlinks, oversized files (> 30 MB), empty files, or non-PNG magic headers.
//! - Never modifies external directories or stores external paths in project files.

use serde::Serialize;
use std::fs;
use std::path::Path;

const MAX_POSE_PNG_BYTES: u64 = 30 * 1024 * 1024;
const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

const ALLOWED_POSE_STEMS: [&str; 9] = [
    "neutral",
    "speaking",
    "angry",
    "confused",
    "surprised",
    "pointing",
    "sad",
    "thinking",
    "hello",
];

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PoseFolderFile {
    pub name: String,
    pub bytes: Vec<u8>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PoseFolderReadResult {
    pub folder_name: String,
    pub files: Vec<PoseFolderFile>,
}

fn canonical_pose_filename(file_name: &str) -> Option<String> {
    let trimmed = file_name.trim();
    let lower = trimmed.to_ascii_lowercase();
    let stem = lower.strip_suffix(".png")?;
    if ALLOWED_POSE_STEMS.contains(&stem) {
        Some(format!("{stem}.png"))
    } else {
        None
    }
}

pub fn read_pose_folder_from_path(dir: &Path) -> Result<PoseFolderReadResult, String> {
    if !dir.exists() {
        return Err("Selected pose folder does not exist".to_string());
    }
    let meta = fs::symlink_metadata(dir).map_err(|e| format!("Cannot inspect pose folder: {e}"))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err("Selected path is not a regular folder".to_string());
    }

    let folder_name = dir
        .file_name()
        .map(|s| s.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "poses".to_string());

    let entries = fs::read_dir(dir).map_err(|e| format!("Cannot read pose folder: {e}"))?;
    let mut raw_candidates: Vec<(String, std::path::PathBuf)> = Vec::new();

    for entry_res in entries {
        let entry = entry_res.map_err(|e| format!("Cannot read folder entry: {e}"))?;
        let ft = entry
            .file_type()
            .map_err(|e| format!("Cannot inspect folder entry type: {e}"))?;
        if ft.is_symlink() || !ft.is_file() {
            continue;
        }
        let raw_name = entry.file_name().to_string_lossy().to_string();
        if canonical_pose_filename(&raw_name).is_some() {
            raw_candidates.push((raw_name, entry.path()));
        }
    }

    // Sort by original filename so case-insensitive collisions on non-macOS filesystems are deterministic.
    raw_candidates.sort_by(|a, b| a.0.cmp(&b.0));

    let mut by_canonical: std::collections::BTreeMap<String, PoseFolderFile> =
        std::collections::BTreeMap::new();

    for (raw_name, path) in raw_candidates {
        let Some(canon_name) = canonical_pose_filename(&raw_name) else {
            continue;
        };
        if by_canonical.contains_key(&canon_name) {
            continue;
        }
        let file_meta =
            fs::metadata(&path).map_err(|e| format!("Cannot stat '{raw_name}': {e}"))?;
        if file_meta.len() == 0 || file_meta.len() > MAX_POSE_PNG_BYTES {
            continue;
        }
        let bytes = fs::read(&path).map_err(|e| format!("Cannot read '{raw_name}': {e}"))?;
        if bytes.len() < 24 || bytes[0..8] != PNG_MAGIC {
            continue;
        }
        by_canonical.insert(
            canon_name.clone(),
            PoseFolderFile {
                name: canon_name,
                bytes,
            },
        );
    }

    let mut ordered = Vec::new();
    for stem in ALLOWED_POSE_STEMS {
        let key = format!("{stem}.png");
        if let Some(item) = by_canonical.remove(&key) {
            ordered.push(item);
        }
    }

    Ok(PoseFolderReadResult {
        folder_name,
        files: ordered,
    })
}

#[tauri::command]
pub fn read_pose_folder(dir: String) -> Result<PoseFolderReadResult, String> {
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return Err("Folder path is empty".to_string());
    }
    read_pose_folder_from_path(Path::new(trimmed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_valid_png(tag: u8) -> Vec<u8> {
        let mut b = vec![0u8; 32];
        b[0..8].copy_from_slice(&PNG_MAGIC);
        b[8..12].copy_from_slice(&13u32.to_be_bytes());
        b[12..16].copy_from_slice(b"IHDR");
        b[16..20].copy_from_slice(&512u32.to_be_bytes());
        b[20..24].copy_from_slice(&768u32.to_be_bytes());
        b[31] = tag;
        b
    }

    #[test]
    fn reads_only_recognized_valid_pose_pngs_in_canonical_order() {
        let uniq = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("rss_pose_test_{uniq}"));
        let nested = dir.join("Maya");
        fs::create_dir_all(&nested).unwrap();

        fs::write(nested.join("angry.png"), make_valid_png(1)).unwrap();
        fs::write(nested.join("Neutral.PNG"), make_valid_png(2)).unwrap();
        fs::write(nested.join("thinking.png"), make_valid_png(3)).unwrap();
        // Unrecognized or non-PNG files must be ignored safely
        fs::write(nested.join("random.png"), make_valid_png(4)).unwrap();
        fs::write(nested.join("speaking.png"), b"not-a-png").unwrap();
        fs::write(nested.join("notes.txt"), b"hello").unwrap();

        let res = read_pose_folder_from_path(&nested).unwrap();
        assert_eq!(res.folder_name, "Maya");
        let names: Vec<&str> = res.files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, vec!["neutral.png", "angry.png", "thinking.png"]);
        assert_eq!(res.files[0].bytes[31], 2);
        assert_eq!(res.files[1].bytes[31], 1);
        assert_eq!(res.files[2].bytes[31], 3);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_missing_or_file_path() {
        let missing = std::env::temp_dir().join("rss_nonexistent_pose_dir_999999");
        assert!(read_pose_folder_from_path(&missing).is_err());
    }
}
