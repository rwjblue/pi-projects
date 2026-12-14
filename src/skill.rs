use anyhow::{Context, Result, ensure};
use std::{
    collections::HashSet,
    env,
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const NAME: &str = "projects";
const FILE: &str = "SKILL.md";
pub const STUB: &[u8] = include_bytes!("../skills/projects/SKILL.md");
pub const GUIDE: &[u8] = include_bytes!("../docs/agent-guide.md");

fn install_roots(override_root: Option<&Path>) -> Result<Vec<PathBuf>> {
    if let Some(root) = override_root {
        return Ok(vec![root.to_owned()]);
    }
    let home = env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|home| home.is_absolute())
        .context("set HOME to an absolute path or pass --dir <SKILLS_ROOT>")?;
    let mut roots = vec![home.join(".agents").join("skills")];
    let claude = home.join(".claude");
    if claude.is_dir() {
        roots.push(claude.join("skills"));
    }
    Ok(roots)
}

pub fn show(out: &mut impl Write) -> Result<()> {
    out.write_all(GUIDE)?;
    Ok(())
}

pub fn install(override_root: Option<&Path>, out: &mut impl Write) -> Result<()> {
    let roots = install_roots(override_root)?;
    let mut seen = HashSet::new();
    let mut errors = Vec::new();
    for root in roots {
        match install_in(&root, &mut seen) {
            Ok(Some((path, installed))) => {
                let status = if installed {
                    "Installed skill"
                } else {
                    "Skill already installed"
                };
                writeln!(out, "{status}: {}", path.display())?;
            }
            Ok(None) => continue,
            Err(err) => errors.push(format!("{err:#}")),
        }
    }
    ensure!(errors.is_empty(), "{}", errors.join("; "));
    Ok(())
}

#[cfg(unix)]
fn install_in(root: &Path, seen: &mut HashSet<PathBuf>) -> Result<Option<(PathBuf, bool)>> {
    use rustix::{
        fs::{self as unix, Mode, OFlags, RenameFlags},
        io::Errno,
    };

    const DIR_FLAGS: OFlags = OFlags::RDONLY
        .union(OFlags::CLOEXEC)
        .union(OFlags::DIRECTORY)
        .union(OFlags::NOFOLLOW);

    fn matches_installed(root: &File, path: &Path) -> Result<bool> {
        let conflict = || {
            format!(
                "existing skill conflicts with bundled skill at {}; refusing to overwrite",
                path.display()
            )
        };
        let skill = match unix::openat(root, NAME, DIR_FLAGS, Mode::empty()) {
            Ok(dir) => dir,
            Err(Errno::NOENT) => return Ok(false),
            Err(err) => return Err(err).with_context(conflict),
        };
        let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
        let file =
            File::from(unix::openat(&skill, FILE, flags, Mode::empty()).with_context(conflict)?);
        ensure!(file.metadata()?.is_file(), "{}", conflict());
        let mut bytes = Vec::new();
        file.take(STUB.len() as u64 + 1).read_to_end(&mut bytes)?;
        ensure!(bytes == STUB, "{}", conflict());
        Ok(true)
    }

    ensure!(!root.as_os_str().is_empty(), "--dir must not be empty");
    let root_context = || format!("open skills root {}", root.display());
    fs::create_dir_all(root).with_context(root_context)?;
    let root_path = fs::canonicalize(root).with_context(root_context)?;
    if !seen.insert(root_path.clone()) {
        return Ok(None);
    }
    let root_fd =
        File::from(unix::open(&root_path, DIR_FLAGS, Mode::empty()).with_context(root_context)?);
    let path = root_path.join(NAME).join(FILE);
    if matches_installed(&root_fd, &path)? {
        return Ok(Some((path, false)));
    }

    let staging = tempfile::Builder::new()
        .prefix(".projects-install-")
        .tempdir_in(&root_path)
        .context("stage the bundled skill")?;
    File::create_new(staging.path().join(FILE))
        .and_then(|mut file| file.write_all(STUB))
        .context("write the bundled skill")?;
    let stage_name = staging
        .path()
        .file_name()
        .context("missing staging filename")?;
    match unix::renameat_with(&root_fd, stage_name, &root_fd, NAME, RenameFlags::NOREPLACE) {
        Ok(()) => {
            let _ = staging.keep();
            Ok(Some((path, true)))
        }
        Err(Errno::EXIST) if matches_installed(&root_fd, &path)? => Ok(Some((path, false))),
        Err(err) => Err(err)
            .with_context(|| format!("install skill without overwriting {}", path.display())),
    }
}

#[cfg(windows)]
fn install_in(root: &Path, seen: &mut HashSet<PathBuf>) -> Result<Option<(PathBuf, bool)>> {
    fn matches_installed(dest_dir: &Path, path: &Path) -> Result<bool> {
        let conflict = || {
            format!(
                "existing skill conflicts with bundled skill at {}; refusing to overwrite",
                path.display()
            )
        };
        let dir_meta = match fs::symlink_metadata(dest_dir) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e).with_context(conflict),
        };
        ensure!(
            dir_meta.is_dir() && !dir_meta.file_type().is_symlink(),
            "{}",
            conflict()
        );
        let file_meta = fs::symlink_metadata(path).with_context(conflict)?;
        ensure!(
            file_meta.is_file() && !file_meta.file_type().is_symlink(),
            "{}",
            conflict()
        );
        let mut bytes = Vec::new();
        File::open(path)?
            .take(STUB.len() as u64 + 1)
            .read_to_end(&mut bytes)?;
        ensure!(bytes == STUB, "{}", conflict());
        Ok(true)
    }

    ensure!(!root.as_os_str().is_empty(), "--dir must not be empty");
    let root_context = || format!("open skills root {}", root.display());
    fs::create_dir_all(root).with_context(root_context)?;
    let root_path = fs::canonicalize(root).with_context(root_context)?;
    if !seen.insert(root_path.clone()) {
        return Ok(None);
    }
    let dest_dir = root_path.join(NAME);
    let path = dest_dir.join(FILE);
    if matches_installed(&dest_dir, &path)? {
        return Ok(Some((path, false)));
    }

    let staging = tempfile::Builder::new()
        .prefix(".projects-install-")
        .tempdir_in(&root_path)
        .context("stage the bundled skill")?;
    File::create_new(staging.path().join(FILE))
        .and_then(|mut file| file.write_all(STUB))
        .context("write the bundled skill")?;
    match fs::rename(staging.path(), &dest_dir) {
        Ok(()) => {
            let _ = staging.keep();
            Ok(Some((path, true)))
        }
        Err(_) if matches_installed(&dest_dir, &path)? => Ok(Some((path, false))),
        Err(err) => Err(err)
            .with_context(|| format!("install skill without overwriting {}", path.display())),
    }
}
