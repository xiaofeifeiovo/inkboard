//! File I/O for the IPC commands: plain path helpers (unit-tested without a runtime), native
//! open/save dialogs (`tauri-plugin-dialog`), and native vector-PDF export via `inkboard-core`.

use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
#[cfg(desktop)]
use tauri::Manager;
use tauri::Runtime;
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder, FilePath};

/// `{ path, name, content }` (contract `NativeFile`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NativeFile {
    pub path: String,
    pub name: String,
    pub content: String,
}

/// `{ path, name }` (contract `SavedFile`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SavedFile {
    pub path: String,
    pub name: String,
}

impl SavedFile {
    fn new(path: &Path) -> Self {
        Self {
            path: path.to_string_lossy().into_owned(),
            name: file_name(path),
        }
    }
}

/// Contract `PdfExportOptions`: every field optional; missing ones keep
/// [`inkboard_core::PdfLayoutOptions::default`] (A4 portrait, margin 36, min width 720, padding 8).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PdfExportOptions {
    pub page_width: Option<f64>,
    pub page_height: Option<f64>,
    pub margin: Option<f64>,
    pub min_width: Option<f64>,
    pub padding: Option<f64>,
    pub title: Option<String>,
}

impl From<PdfExportOptions> for inkboard_core::PdfLayoutOptions {
    fn from(o: PdfExportOptions) -> Self {
        let d = inkboard_core::PdfLayoutOptions::default();
        inkboard_core::PdfLayoutOptions {
            title: o.title,
            page_size: inkboard_core::Size {
                width: o.page_width.unwrap_or(d.page_size.width),
                height: o.page_height.unwrap_or(d.page_size.height),
            },
            margin: o.margin.unwrap_or(d.margin),
            min_width: o.min_width.unwrap_or(d.min_width),
            padding: o.padding.unwrap_or(d.padding),
        }
    }
}

// MARK: - Path helpers

pub fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

/// `foo/bar.inkboard` → `foo/bar.md` (the global-conversion transcript lives next to the board).
pub fn sibling_markdown_path(board_path: &Path) -> PathBuf {
    board_path.with_extension("md")
}

/// Appends `.ext` (the filter's first extension) when the chosen name has no extension, e.g. a
/// Linux save dialog where the user typed `笔记`.
pub fn ensure_extension(path: PathBuf, extensions: &[String]) -> PathBuf {
    match extensions.first() {
        Some(ext) if path.extension().is_none() && !ext.is_empty() => {
            path.with_extension(ext.trim_start_matches('.'))
        }
        _ => path,
    }
}

/// True for a path that names an `.inkboard` file (case-insensitive extension).
pub fn is_board_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("inkboard"))
}

// MARK: - Read / write

pub fn read_text_file(path: &Path) -> Result<NativeFile, String> {
    let content =
        fs::read_to_string(path).map_err(|e| format!("无法读取「{}」：{e}", file_name(path)))?;
    Ok(NativeFile {
        path: path.to_string_lossy().into_owned(),
        name: file_name(path),
        content,
    })
}

/// Writes through a hidden temporary sibling and renames it over the target, so a crash or full
/// disk never leaves a half-written board behind.
pub fn write_bytes_file(path: &Path, bytes: &[u8]) -> Result<SavedFile, String> {
    let fail = |e: std::io::Error| format!("无法写入「{}」：{e}", file_name(path));
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let tmp = dir.join(format!(".{}.inkboard-tmp", file_name(path)));
    let result = (|| {
        let mut file = fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        return Err(fail(e));
    }
    Ok(SavedFile::new(path))
}

pub fn write_text_file(path: &Path, content: &str) -> Result<SavedFile, String> {
    write_bytes_file(path, content.as_bytes())
}

pub fn save_sibling_markdown(board_path: &Path, content: &str) -> Result<SavedFile, String> {
    if board_path.as_os_str().is_empty() {
        return Err("文稿尚未存储，无法确定 Markdown 的位置".into());
    }
    write_text_file(&sibling_markdown_path(board_path), content)
}

// MARK: - PDF

/// Board JSON (`.inkboard` file format) → vector PDF 1.4 bytes; `None` for an empty board.
pub fn export_pdf_native(
    board_json: &str,
    options: Option<PdfExportOptions>,
) -> Result<Option<Vec<u8>>, String> {
    let board = inkboard_core::decode_json(board_json).map_err(|e| format!("文稿格式无效：{e}"))?;
    Ok(inkboard_core::export_pdf(
        &board,
        options.unwrap_or_default().into(),
    ))
}

// MARK: - Dialogs

fn into_path(file: FilePath) -> Result<PathBuf, String> {
    file.into_path()
        .map_err(|e| format!("无法使用所选文件：{e}"))
}

fn filter_refs(extensions: &[String]) -> Vec<&str> {
    extensions
        .iter()
        .map(|e| e.trim_start_matches('.'))
        .collect()
}

fn file_dialog<R: Runtime>(app: &tauri::AppHandle<R>) -> FileDialogBuilder<R> {
    let dialog = app.dialog().file();
    #[cfg(desktop)]
    if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) {
        return dialog.set_parent(&window);
    }
    dialog
}

/// Native open panel for `.inkboard` files; `None` when cancelled.
pub async fn open_board_dialog<R: Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<Option<NativeFile>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let dialog = file_dialog(app).add_filter("Inkboard", &["inkboard"]);
    dialog.pick_file(move |file| {
        let _ = tx.send(file);
    });
    match rx.await.map_err(|_| "打开面板已关闭".to_string())? {
        None => Ok(None),
        Some(file) => read_text_file(&into_path(file)?).map(Some),
    }
}

/// Native save panel; `None` when cancelled.
pub async fn save_dialog<R: Runtime>(
    app: &tauri::AppHandle<R>,
    suggested_name: &str,
    filter_name: &str,
    extensions: &[String],
) -> Result<Option<PathBuf>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = file_dialog(app).set_file_name(suggested_name);
    if !extensions.is_empty() {
        dialog = dialog.add_filter(filter_name, &filter_refs(extensions));
    }
    dialog.save_file(move |file| {
        let _ = tx.send(file);
    });
    match rx.await.map_err(|_| "存储面板已关闭".to_string())? {
        None => Ok(None),
        Some(file) => Ok(Some(ensure_extension(into_path(file)?, extensions))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "inkboard-desktop-test-{}-{name}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sibling_markdown_paths() {
        assert_eq!(
            sibling_markdown_path(Path::new("foo/bar.inkboard")),
            PathBuf::from("foo/bar.md")
        );
        assert_eq!(
            sibling_markdown_path(Path::new("/Users/me/笔记/多元统计分析.inkboard")),
            PathBuf::from("/Users/me/笔记/多元统计分析.md")
        );
        assert_eq!(
            sibling_markdown_path(Path::new("a/b.c/指数函数 线性组合.v2.inkboard")),
            PathBuf::from("a/b.c/指数函数 线性组合.v2.md")
        );
        assert_eq!(
            sibling_markdown_path(Path::new("无扩展名")),
            PathBuf::from("无扩展名.md")
        );
    }

    #[test]
    fn extension_and_board_detection() {
        let exts = vec!["inkboard".to_string()];
        assert_eq!(
            ensure_extension(PathBuf::from("/t/笔记"), &exts),
            PathBuf::from("/t/笔记.inkboard")
        );
        assert_eq!(
            ensure_extension(PathBuf::from("/t/a.inkboard"), &exts),
            PathBuf::from("/t/a.inkboard")
        );
        assert_eq!(
            ensure_extension(PathBuf::from("/t/a"), &[]),
            PathBuf::from("/t/a")
        );
        assert!(is_board_path(Path::new("/x/草稿.INKBOARD")));
        assert!(!is_board_path(Path::new("/x/a.md")));
        assert!(!is_board_path(Path::new("--flag")));
    }

    #[test]
    fn write_read_roundtrip_in_nested_chinese_dirs() {
        let dir = scratch("rw").join("嵌套").join("目录");
        fs::create_dir_all(&dir).unwrap();
        let board = dir.join("测试 白板.inkboard");
        let saved = write_text_file(&board, "{\"version\":2,\"strokes\":[]}").unwrap();
        assert_eq!(saved.name, "测试 白板.inkboard");
        let read = read_text_file(&board).unwrap();
        assert_eq!(read.content, "{\"version\":2,\"strokes\":[]}");
        assert_eq!(read.name, "测试 白板.inkboard");

        let md = save_sibling_markdown(&board, "# 标题\n").unwrap();
        assert_eq!(md.name, "测试 白板.md");
        assert_eq!(
            fs::read_to_string(dir.join("测试 白板.md")).unwrap(),
            "# 标题\n"
        );

        // Overwrite keeps no temp file behind.
        write_bytes_file(&board, b"new").unwrap();
        assert_eq!(fs::read(&board).unwrap(), b"new");
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".inkboard-tmp"))
            .collect();
        assert!(leftovers.is_empty());

        assert!(read_text_file(&dir.join("缺失.inkboard"))
            .unwrap_err()
            .contains("缺失.inkboard"));
        assert!(write_text_file(&dir.join("不存在的目录").join("x.md"), "x").is_err());
        assert!(save_sibling_markdown(Path::new(""), "x").is_err());
        fs::remove_dir_all(scratch("rw")).unwrap();
    }

    #[test]
    fn native_pdf_from_real_sample() {
        let sample = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../test/test.inkboard"
        );
        let json = fs::read_to_string(sample).expect("test/test.inkboard sample");
        let pdf = export_pdf_native(&json, None)
            .unwrap()
            .expect("non-empty board exports");
        assert!(pdf.starts_with(b"%PDF-1.4"), "header: {:?}", &pdf[..8]);
        assert!(pdf.ends_with(b"%%EOF\n") || pdf.ends_with(b"%%EOF"));

        let titled = export_pdf_native(
            &json,
            Some(PdfExportOptions {
                title: Some("中文标题".into()),
                page_width: Some(842.0),
                page_height: Some(595.0),
                ..Default::default()
            }),
        )
        .unwrap()
        .unwrap();
        assert!(titled.starts_with(b"%PDF-1.4"));
        assert_ne!(titled, pdf);

        assert_eq!(
            export_pdf_native(r#"{"version":2,"strokes":[]}"#, None).unwrap(),
            None
        );
        assert!(export_pdf_native("not json", None).is_err());
    }

    #[test]
    fn pdf_options_deserialize_from_contract_shape() {
        let o: PdfExportOptions =
            serde_json::from_str(r#"{"pageWidth":100,"title":null}"#).unwrap();
        let layout: inkboard_core::PdfLayoutOptions = o.into();
        assert_eq!(layout.page_size.width, 100.0);
        assert_eq!(
            layout.page_size.height,
            inkboard_core::PdfLayoutOptions::default().page_size.height
        );
    }
}
