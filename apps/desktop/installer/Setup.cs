using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

// The setup exe's version resource: Explorer and Get-Item VersionInfo.ProductVersion read the informational
// version, which must be exactly the app version (1.1.4); the file version has the fourth part.
[assembly: AssemblyTitle("JOY Media Setup")]
[assembly: AssemblyProduct("JOY Media")]
[assembly: AssemblyCompany("JOY Team")]
[assembly: AssemblyInformationalVersion(JoyMedia.Setup.InstallerEngine.ProductVersion)]
[assembly: AssemblyFileVersion(JoyMedia.Setup.InstallerEngine.ProductVersion + ".0")]
[assembly: AssemblyVersion(JoyMedia.Setup.InstallerEngine.ProductVersion + ".0")]

namespace JoyMedia.Setup
{
    static class Program
    {
        [STAThread]
        static void Main(string[] args)
        {
            bool silent = false;
            foreach (string arg in args)
            {
                if (arg.Equals("/s", StringComparison.OrdinalIgnoreCase) ||
                    arg.Equals("-s", StringComparison.OrdinalIgnoreCase) ||
                    arg.Equals("--silent", StringComparison.OrdinalIgnoreCase) ||
                    arg.Equals("-silent", StringComparison.OrdinalIgnoreCase))
                {
                    silent = true;
                }
            }

            if (silent)
            {
                InstallerEngine.InstallSync();
                return;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new InstallerForm());
        }
    }

    public static class InstallerEngine
    {
        /// <summary>Single source of truth for the installer's product version. Keep in sync with
        /// the payload archive name passed to build-installer.ps1 (-Version).</summary>
        public const string ProductVersion = "1.1.4";

        private const string LockFileName = ".joy-upgrade.lock";
        private const string JournalFileName = ".joy-upgrade-journal.json";
        private const string JournalTempPrefix = ".joy-upgrade-journal.json.tmp-";
        private const string StageDirPrefix = ".joy-upgrade-stage-";
        private const string BackupDirPrefix = ".joy-upgrade-backup-";
        private const string QuarantineDirPrefix = ".joy-upgrade-quarantine-";
        private const string StageFingerprintsFileName = ".joy-stage-fingerprints.json";
        private const string StageMovedDirName = ".joy-moved";
        private const string UninstallJournalFileName = ".joy-uninstall-journal.json";
        private const string UninstallJournalTempPrefix = ".joy-uninstall-journal.json.tmp-";
        private const string UninstallControlPrefix = ".joy-uninstall";
        private const string HostCapabilitiesFileName = "host-capabilities.json";
        private const string InstallReceiptFileName = "install-receipt.json";
        private const int InstallerMutexTimeoutMs = 2000;
        private const uint FileFlagBackupSemantics = 0x02000000;
        private const uint MoveFileReplaceExisting = 0x00000001;
        private const uint MoveFileWriteThrough = 0x00000008;

        public static readonly string[] RequiredPayloadFiles = new string[]
        {
            "joy-media.exe",
            "host-capabilities.json",
            "uninstall.cmd",
            "icudtl.dat",
            "resources.pak",
            "v8_context_snapshot.bin",
            "snapshot_blob.bin",
            "chrome_100_percent.pak",
            "chrome_200_percent.pak",
            "ffmpeg.dll",
            "bin/joy-cli-node.exe",
            "bin/joy.cmd",
            "bin/joy-media.cmd",
            "bin/NODE-LICENSE.txt",
            "resources/app/package.json",
            "resources/app/dist/main/electron-entry.js",
            "resources/app/dist/preload/preload.cjs",
            "resources/app/renderer/index.html",
            "resources/app/renderer/headless-render.html",
            "resources/app/cli/joy-media-bundle.mjs",
            "resources/app/worker/joy-worker.exe",
            "resources/app/worker/index.js",
            "resources/app/node_modules/playwright-core/package.json"
        };

        private const string JoyExeRelativePath = "joy-media.exe";
        private const string JoyAppPackageJsonRelativePath = "resources/app/package.json";
        private const string JoyMainEntryRelativePath = "resources/app/dist/main/electron-entry.js";
        private const string UninstallerCmdFileName = "uninstall.cmd";
        private const long MaxPackageJsonBytes = 1024 * 1024;
        private const long MaxInventoryJsonBytes = 16L * 1024L * 1024L;

        private static readonly string[] OwnedRootMetadataAndShims = new string[]
        {
            "host-capabilities.json",
            "install-receipt.json",
            "uninstall.cmd",
            "Setup-JoyMedia.ps1",
            "install.cmd",
            "joy.cmd",
            "joy-media.cmd"
        };

        private static readonly string[] LegacyAdditionalFixedOwnedFiles = new string[]
        {
            "d3dcompiler_47.dll",
            "dxcompiler.dll",
            "dxil.dll",
            "LICENSE",
            "LICENSES.chromium.html",
            "version",
            "vk_swiftshader.dll",
            "vk_swiftshader_icd.json",
            "vulkan-1.dll",
            "locales/en-US.pak"
        };

        private static readonly string[] SetupOnlyRootScripts = new string[]
        {
            "Setup-JoyMedia.ps1",
            "install.cmd"
        };

        [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFileW(
            string lpFileName,
            uint dwDesiredAccess,
            FileShare dwShareMode,
            IntPtr lpSecurityAttributes,
            FileMode dwCreationDisposition,
            uint dwFlagsAndAttributes,
            IntPtr hTemplateFile);

        [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetFinalPathNameByHandleW(
            SafeFileHandle hFile,
            StringBuilder lpszFilePath,
            uint cchFilePath,
            uint dwFlags);

        [DllImport("kernel32.dll", EntryPoint = "MoveFileExW", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool MoveFileExW(
            string lpExistingFileName,
            string lpNewFileName,
            uint dwFlags);

        public static string GetInstallPath()
        {
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return Path.Combine(localAppData, "Programs", "JOY Media");
        }

        public static void InstallSync(Action<int, string> progressCallback = null)
        {
            string installPath = GetInstallPath();
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream resourceStream = asm.GetManifestResourceStream("payload.zip"))
            {
                if (resourceStream == null || !resourceStream.CanRead)
                {
                    throw new InvalidOperationException("Installer payload not found in assembly resources.");
                }
                InstallPayloadStream(resourceStream, installPath, progressCallback);
            }

            string resolvedInstall = Path.GetFullPath(installPath)
                .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);

            if (progressCallback != null) progressCallback(90, "Creating shortcuts...");
            CreateShortcuts(resolvedInstall);

            if (progressCallback != null) progressCallback(95, "Registering PATH and uninstaller...");
            RegisterUserPath(resolvedInstall);
            RegisterUninstaller(resolvedInstall);

            if (progressCallback != null) progressCallback(100, "Installation complete!");
        }

        public static void InstallPayloadStream(
            Stream resourceStream,
            string installPath,
            Action<int, string> progressCallback = null)
        {
            if (resourceStream == null || !resourceStream.CanRead)
            {
                throw new InvalidOperationException("Installer payload stream is missing or unreadable.");
            }
            if (string.IsNullOrWhiteSpace(installPath))
            {
                throw new ArgumentException("Installation path must not be empty.", "installPath");
            }

            if (progressCallback != null) progressCallback(5, "Validating installation directory and payload...");

            string resolvedInstall;
            string canonicalInstall;
            ValidateAndResolveInstallDestination(installPath, out resolvedInstall, out canonicalInstall);

            string mutexName = ComputeInstallerMutexName(canonicalInstall);
            bool mutexOwned = false;
            FileStream lockFileStream = null;
            string lockFilePath = Path.Combine(resolvedInstall, LockFileName);
            bool createdInstallDir = false;
            bool installCommitted = false;

            using (Mutex installerMutex = new Mutex(false, mutexName))
            {
                try
                {
                    try
                    {
                        mutexOwned = installerMutex.WaitOne(InstallerMutexTimeoutMs, false);
                    }
                    catch (AbandonedMutexException)
                    {
                        mutexOwned = true;
                    }

                    if (!mutexOwned)
                    {
                        throw new InvalidOperationException(
                            "Another JOY Media installer is already modifying the installation directory: "
                            + resolvedInstall);
                    }

                    // Re-verify destination ancestry after taking the per-target mutex.
                    ValidateAndResolveInstallDestination(installPath, out resolvedInstall, out canonicalInstall);
                    lockFilePath = Path.Combine(resolvedInstall, LockFileName);

                    if (Directory.Exists(resolvedInstall))
                    {
                        ProbeExistingLockFileNotHeld(lockFilePath, resolvedInstall);
                        AssertExistingDirectoryAdmissible(resolvedInstall);

                        lockFileStream = AcquireDirectoryLockFile(lockFilePath, resolvedInstall);
                        AssertNoPendingUninstallEntries(resolvedInstall);
                        RecoverInterruptedInstallIfNeeded(resolvedInstall);
                    }

                    // 1. Validate archive header before creating a brand-new install directory or staging files.
                    using (ZipArchive archive = new ZipArchive(resourceStream, ZipArchiveMode.Read))
                    {
                        if (archive.Entries.Count == 0)
                        {
                            throw new InvalidOperationException("Installer payload archive is empty.");
                        }

                        if (!Directory.Exists(resolvedInstall))
                        {
                            Directory.CreateDirectory(resolvedInstall);
                            createdInstallDir = true;
                            lockFileStream = AcquireDirectoryLockFile(lockFilePath, resolvedInstall);
                        }
                        else
                        {
                            SweepStaleUpgradeDirectories(
                                resolvedInstall,
                                !HasPositiveJoyInstallationEvidence(resolvedInstall));
                        }

                        bool isFreshInstall = !HasPositiveJoyInstallationEvidence(resolvedInstall);
                        string installMode = isFreshInstall ? "fresh" : "upgrade";
                        string swapToken = Guid.NewGuid().ToString("N").ToLowerInvariant();
                        string stageDirName = StageDirPrefix + swapToken;
                        string backupDirName = BackupDirPrefix + swapToken;
                        string stageDir = Path.Combine(resolvedInstall, stageDirName);
                        string backupDir = Path.Combine(resolvedInstall, backupDirName);
                        string journalPath = Path.Combine(resolvedInstall, JournalFileName);

                        // 2. Extract payload into a sibling staging directory and validate all required files before swap.
                        try
                        {
                            if (isFreshInstall)
                            {
                                AssertFreshDestinationCleanForJournal(resolvedInstall, stageDirName, backupDirName);
                                string freshStagingJournal = UpgradeJournal.Serialize(
                                    1,
                                    "joy-media",
                                    "fresh",
                                    "staging",
                                    swapToken,
                                    stageDirName,
                                    backupDirName,
                                    new List<string>(),
                                    new Dictionary<string, string>(StringComparer.Ordinal),
                                    new List<string>(),
                                    new List<string>());
                                PublishUpgradeJournalAtomically(resolvedInstall, freshStagingJournal);
                                UpgradeJournal selfCheckedStaging;
                                string stagingParityErr;
                                if (!TryValidateUpgradeJournal(
                                    resolvedInstall,
                                    out selfCheckedStaging,
                                    out stagingParityErr))
                                {
                                    throw new InvalidOperationException(
                                        "Internal staging journal parity check failed: " + stagingParityErr);
                                }
                            }

                            Directory.CreateDirectory(stageDir);
                            if (progressCallback != null) progressCallback(15, "Staging application components...");

                            string stageRoot = Path.GetFullPath(stageDir)
                                .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
                                + Path.DirectorySeparatorChar;
                            int count = archive.Entries.Count;
                            int i = 0;
                            foreach (ZipArchiveEntry entry in archive.Entries)
                            {
                                string rel = entry.FullName;
                                if (rel.StartsWith("joy-media-win32-x64/", StringComparison.OrdinalIgnoreCase))
                                {
                                    rel = rel.Substring("joy-media-win32-x64/".Length);
                                }
                                else if (rel.StartsWith("joy-media-win32-x64\\", StringComparison.OrdinalIgnoreCase))
                                {
                                    rel = rel.Substring("joy-media-win32-x64\\".Length);
                                }
                                if (string.IsNullOrEmpty(rel))
                                {
                                    continue;
                                }

                                string destPath = Path.GetFullPath(Path.Combine(stageDir, rel));
                                if (!destPath.StartsWith(stageRoot, StringComparison.OrdinalIgnoreCase))
                                {
                                    throw new InvalidOperationException(
                                        "Installer payload entry escapes the staging directory: " + entry.FullName);
                                }

                                string topSegment = GetTopRelativeSegment(stageRoot, destPath);
                                if (IsReservedUpgradeControlName(topSegment))
                                {
                                    throw new InvalidOperationException(
                                        "Installer payload entry uses a reserved control name: " + entry.FullName);
                                }

                                if (string.IsNullOrEmpty(entry.Name) || rel.EndsWith("/") || rel.EndsWith("\\"))
                                {
                                    Directory.CreateDirectory(destPath);
                                }
                                else
                                {
                                    string dir = Path.GetDirectoryName(destPath);
                                    if (!Directory.Exists(dir))
                                    {
                                        Directory.CreateDirectory(dir);
                                    }
                                    entry.ExtractToFile(destPath, true);
                                }
                                i++;
                                if (progressCallback != null && count > 0 && i % 10 == 0)
                                {
                                    int pct = 15 + (int)((float)i / count * 65);
                                    progressCallback(pct, string.Format("Staging {0}...", entry.Name));
                                }
                            }

                            // v1.1.0 and earlier put CLI launchers in the install root; refuse a staged root carrying them.
                            foreach (string legacyLauncher in new string[] { "joy.cmd", "joy-media.cmd" })
                            {
                                string stagedLegacy = Path.Combine(stageDir, legacyLauncher);
                                if (EntryExists(stagedLegacy))
                                {
                                    throw new InvalidOperationException(
                                        "Staged installer payload must not contain root CLI launcher '"
                                        + legacyLauncher + "'.");
                                }
                            }

                            ValidatePayloadDirectory(stageDir, "Staged installer payload", true);
                        }
                        catch
                        {
                            try { if (Directory.Exists(stageDir)) DeleteDirectorySafeRecursive(stageDir); } catch { }
                            SweepJournalTempFiles(resolvedInstall);
                            if (isFreshInstall)
                            {
                                try { if (File.Exists(journalPath)) File.Delete(journalPath); } catch { }
                            }
                            throw;
                        }

                        // 3. Atomically journal the file-level swap plan, back up only prior-owned regular files,
                        // move incoming staged files in, validate post-swap installation, persist committed phase
                        // before non-recursive artifact retirement, and roll back on failure preserving unowned files.
                        if (progressCallback != null) progressCallback(82, "Applying application update...");
                        List<string> stagedNames = new List<string>();
                        List<string> replaceNames = new List<string>();
                        List<string> preExistingNames = new List<string>();
                        Dictionary<string, string> stageDigests;
                        try
                        {
                            AssertNoPendingUninstallEntries(resolvedInstall);

                            HashSet<string> incomingFilesLower;
                            HashSet<string> incomingDirPrefixesLower;
                            CollectValidatedStagedRelativeFiles(
                                stageDir,
                                out stagedNames,
                                out incomingFilesLower,
                                out incomingDirPrefixesLower);

                            if (isFreshInstall)
                            {
                                AssertFreshDestinationCleanForJournal(resolvedInstall, stageDirName, backupDirName);
                                replaceNames.AddRange(stagedNames);
                            }
                            else
                            {
                                AssertUpgradeControlEntriesWellFormed(resolvedInstall, stageDirName, false, false);

                                string priorMainRel;
                                if (!IsRegularNonReparseRelativeFile(resolvedInstall, JoyExeRelativePath, true) ||
                                    !IsValidJoyAppPackageManifest(
                                        resolvedInstall,
                                        JoyAppPackageJsonRelativePath,
                                        out priorMainRel))
                                {
                                    throw new InvalidOperationException(
                                        "Existing installation lacks verified positive JOY installation evidence: "
                                        + resolvedInstall);
                                }

                                HashSet<string> priorOwnedByLower = ResolvePriorOwnedFilesSet(
                                    resolvedInstall,
                                    priorMainRel);

                                List<string> ownedPresentRelFiles;
                                List<string> unownedPresentRelFiles;
                                List<string> allLiveRelDirs;
                                HashSet<string> ownedLiveAncestorDirsLower;
                                ScanLiveInstallTreeForUpgrade(
                                    resolvedInstall,
                                    stageDirName,
                                    priorOwnedByLower,
                                    out ownedPresentRelFiles,
                                    out unownedPresentRelFiles,
                                    out allLiveRelDirs,
                                    out ownedLiveAncestorDirsLower);

                                AssertNoUnownedInstallCollisions(
                                    resolvedInstall,
                                    unownedPresentRelFiles,
                                    allLiveRelDirs,
                                    ownedLiveAncestorDirsLower,
                                    incomingFilesLower,
                                    incomingDirPrefixesLower);

                                ownedPresentRelFiles.Sort(CompareCanonicalRelPaths);
                                preExistingNames.AddRange(ownedPresentRelFiles);

                                HashSet<string> preExistingSet = new HashSet<string>(
                                    preExistingNames,
                                    StringComparer.OrdinalIgnoreCase);
                                if (preExistingNames.Count == 0 ||
                                    !HasPositiveJoyInstallationEvidenceAcrossRoots(
                                        resolvedInstall,
                                        resolvedInstall,
                                        preExistingSet))
                                {
                                    throw new InvalidOperationException(
                                        "Existing installation lacks verified positive JOY installation evidence in owned files: "
                                        + resolvedInstall);
                                }

                                HashSet<string> replaceSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                                for (int i = 0; i < stagedNames.Count; i++)
                                {
                                    if (replaceSet.Add(stagedNames[i]))
                                    {
                                        replaceNames.Add(stagedNames[i]);
                                    }
                                }
                                for (int i = 0; i < preExistingNames.Count; i++)
                                {
                                    if (replaceSet.Add(preExistingNames[i]))
                                    {
                                        replaceNames.Add(preExistingNames[i]);
                                    }
                                }
                                replaceNames.Sort(CompareCanonicalRelPaths);
                            }

                            stageDigests = ComputeAndPersistStageFingerprints(stageDir, stagedNames);
                        }
                        catch
                        {
                            try { if (Directory.Exists(stageDir)) DeleteDirectorySafeRecursive(stageDir); } catch { }
                            SweepJournalTempFiles(resolvedInstall);
                            if (isFreshInstall)
                            {
                                try { if (File.Exists(journalPath)) File.Delete(journalPath); } catch { }
                            }
                            throw;
                        }

                        HashSet<string> backupEntriesSet = new HashSet<string>(
                            preExistingNames,
                            StringComparer.OrdinalIgnoreCase);
                        try
                        {
                            Directory.CreateDirectory(backupDir);
                            if (isFreshInstall)
                            {
                                AssertFreshDestinationCleanForJournal(resolvedInstall, stageDirName, backupDirName);
                            }
                            string swappingJournalJson = UpgradeJournal.Serialize(
                                1,
                                "joy-media",
                                installMode,
                                "swapping",
                                swapToken,
                                stageDirName,
                                backupDirName,
                                stagedNames,
                                stageDigests,
                                replaceNames,
                                preExistingNames);
                            PublishUpgradeJournalAtomically(resolvedInstall, swappingJournalJson);

                            UpgradeJournal selfCheckedSwapping;
                            string selfCheckError;
                            if (!TryValidateUpgradeJournal(
                                resolvedInstall,
                                out selfCheckedSwapping,
                                out selfCheckError))
                            {
                                try { DeleteRegularNonReparseFileIfExists(journalPath); } catch { }
                                SweepJournalTempFiles(resolvedInstall);
                                try
                                {
                                    if (Directory.Exists(backupDir) &&
                                        Directory.GetFileSystemEntries(backupDir).Length == 0)
                                    {
                                        Directory.Delete(backupDir, false);
                                    }
                                }
                                catch { }
                                try
                                {
                                    if (Directory.Exists(stageDir))
                                    {
                                        RetireKnownStageDirectory(stageDir, stagedNames);
                                    }
                                }
                                catch { }
                                throw new InvalidOperationException(
                                    "Internal swap-plan parity check failed before live move: " + selfCheckError);
                            }

                            for (int i = 0; i < preExistingNames.Count; i++)
                            {
                                string ownedRel = preExistingNames[i];
                                MoveRegularNonReparseRelativeFile(resolvedInstall, backupDir, ownedRel);
                                PruneEmptyNonReparseAncestorDirectories(resolvedInstall, ownedRel);
                            }

                            for (int i = 0; i < stagedNames.Count; i++)
                            {
                                string incomingRel = stagedNames[i];
                                RecordStageMoveIntent(stageDir, incomingRel, stageDigests[incomingRel]);
                                MoveRegularNonReparseRelativeFile(stageDir, resolvedInstall, incomingRel);
                                PruneEmptyNonReparseAncestorDirectories(stageDir, incomingRel);
                            }

                            ValidatePayloadDirectory(resolvedInstall, "Installed JOY Media directory", false);

                            string committedJournalJson = UpgradeJournal.Serialize(
                                1,
                                "joy-media",
                                installMode,
                                "committed",
                                swapToken,
                                stageDirName,
                                backupDirName,
                                stagedNames,
                                stageDigests,
                                replaceNames,
                                preExistingNames);
                            PublishUpgradeJournalAtomically(resolvedInstall, committedJournalJson);
                            installCommitted = true;
                        }
                        catch
                        {
                            bool allUnplaced = true;
                            for (int idx = stagedNames.Count - 1; idx >= 0; idx--)
                            {
                                string incomingRel = stagedNames[idx];
                                bool stageFileExists = IsRegularNonReparseRelativeFile(stageDir, incomingRel, false);
                                bool backupFileExists = IsRegularNonReparseRelativeFile(backupDir, incomingRel, false);
                                bool isBackupEntry = backupEntriesSet.Contains(incomingRel);
                                if (!stageFileExists && (!isBackupEntry || backupFileExists))
                                {
                                    try
                                    {
                                        if (IsRegularNonReparseRelativeFile(resolvedInstall, incomingRel, false))
                                        {
                                            Directory.CreateDirectory(stageDir);
                                            MoveRegularNonReparseRelativeFile(resolvedInstall, stageDir, incomingRel);
                                        }
                                        if (!IsRegularNonReparseRelativeFile(resolvedInstall, incomingRel, false))
                                        {
                                            ClearStageMoveIntent(stageDir, incomingRel);
                                            PruneEmptyNonReparseAncestorDirectories(resolvedInstall, incomingRel);
                                        }
                                        else
                                        {
                                            allUnplaced = false;
                                        }
                                    }
                                    catch
                                    {
                                        allUnplaced = false;
                                    }
                                }
                            }

                            for (int idx = 0; idx < stagedNames.Count; idx++)
                            {
                                string incomingRel = stagedNames[idx];
                                bool stageFileExists = IsRegularNonReparseRelativeFile(stageDir, incomingRel, false);
                                bool backupFileExists = IsRegularNonReparseRelativeFile(backupDir, incomingRel, false);
                                bool isBackupEntry = backupEntriesSet.Contains(incomingRel);
                                if (!stageFileExists &&
                                    (!isBackupEntry || backupFileExists) &&
                                    EntryExists(RelativePathToOsPath(resolvedInstall, incomingRel)))
                                {
                                    allUnplaced = false;
                                    break;
                                }
                            }

                            if (allUnplaced)
                            {
                                bool allRestored = true;
                                for (int idx = preExistingNames.Count - 1; idx >= 0; idx--)
                                {
                                    string ownedRel = preExistingNames[idx];
                                    try
                                    {
                                        if (IsRegularNonReparseRelativeFile(backupDir, ownedRel, false))
                                        {
                                            MoveRegularNonReparseRelativeFile(backupDir, resolvedInstall, ownedRel);
                                        }
                                        PruneEmptyNonReparseAncestorDirectories(backupDir, ownedRel);
                                    }
                                    catch
                                    {
                                        allRestored = false;
                                    }
                                    if (IsRegularNonReparseRelativeFile(backupDir, ownedRel, false) ||
                                        !IsRegularNonReparseRelativeFile(resolvedInstall, ownedRel, false))
                                    {
                                        allRestored = false;
                                    }
                                }

                                if (allRestored &&
                                    (!Directory.Exists(backupDir) ||
                                     Directory.GetFileSystemEntries(backupDir).Length == 0))
                                {
                                    bool journalRemoved = false;
                                    try
                                    {
                                        DeleteRegularNonReparseFileIfExists(journalPath);
                                        journalRemoved = !EntryExists(journalPath);
                                    }
                                    catch
                                    {
                                        journalRemoved = false;
                                    }
                                    if (journalRemoved)
                                    {
                                        SweepJournalTempFiles(resolvedInstall);
                                        try { if (Directory.Exists(backupDir)) Directory.Delete(backupDir, false); } catch { }
                                        try { if (Directory.Exists(stageDir)) RetireKnownStageDirectory(stageDir, stagedNames); } catch { }
                                    }
                                }
                            }
                            throw;
                        }

                        RetireCommittedUpgradeArtifacts(
                            resolvedInstall,
                            stageDir,
                            backupDir,
                            journalPath,
                            stagedNames,
                            preExistingNames);
                    }
                }
                finally
                {
                    if (lockFileStream != null)
                    {
                        try { lockFileStream.Dispose(); } catch { }
                        lockFileStream = null;
                        try
                        {
                            if (File.Exists(lockFilePath))
                            {
                                File.Delete(lockFilePath);
                            }
                        }
                        catch { }
                    }

                    if (createdInstallDir && !installCommitted)
                    {
                        try
                        {
                            if (Directory.Exists(resolvedInstall) &&
                                Directory.GetFileSystemEntries(resolvedInstall).Length == 0)
                            {
                                Directory.Delete(resolvedInstall, false);
                            }
                        }
                        catch { }
                    }

                    if (mutexOwned)
                    {
                        try { installerMutex.ReleaseMutex(); } catch { }
                    }
                }
            }
        }

        private static void ValidateAndResolveInstallDestination(
            string installPath,
            out string resolvedInstall,
            out string canonicalInstall)
        {
            string full = Path.GetFullPath(installPath);
            string pathRoot = Path.GetPathRoot(full);
            if (string.IsNullOrWhiteSpace(pathRoot))
            {
                throw new InvalidOperationException(
                    "Refusing to install JOY Media into an unrooted path: " + installPath);
            }

            string trimmedRoot = pathRoot.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            string trimmedFull = full.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            if (string.IsNullOrWhiteSpace(trimmedFull) ||
                string.Equals(trimmedFull, trimmedRoot, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException(
                    "Refusing to install JOY Media directly into filesystem root: " + full);
            }

            resolvedInstall = trimmedFull;

            List<string> chain = BuildAncestorChain(pathRoot, resolvedInstall);
            int deepestExistingIdx = -1;
            for (int idx = 0; idx < chain.Count; idx++)
            {
                string component = chain[idx];
                FileAttributes attrs;
                if (!TryGetEntryAttributes(component, out attrs))
                {
                    if (idx == 0)
                    {
                        throw new InvalidOperationException(
                            "Installation drive or root path does not exist: " + component);
                    }
                    break;
                }

                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new InvalidOperationException(
                        "Refusing to install JOY Media into or beneath a symlink or junction directory: "
                        + component);
                }
                if ((attrs & FileAttributes.Directory) == 0)
                {
                    if (idx == chain.Count - 1)
                    {
                        throw new InvalidOperationException(
                            "Refusing to install JOY Media over an existing file: " + resolvedInstall);
                    }
                    throw new InvalidOperationException(
                        "Refusing to install JOY Media beneath an existing file: " + component);
                }

                deepestExistingIdx = idx;
            }

            string canonicalBase = ResolveExistingFinalPath(chain[deepestExistingIdx]);
            string canonicalCombined = canonicalBase;
            for (int idx = deepestExistingIdx + 1; idx < chain.Count; idx++)
            {
                string childName = Path.GetFileName(chain[idx]);
                canonicalCombined = CombinePathPreservingRoot(canonicalCombined, childName);
            }

            string canonicalRoot = Path.GetPathRoot(canonicalCombined);
            if (string.IsNullOrWhiteSpace(canonicalRoot) ||
                string.Equals(
                    canonicalCombined.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar),
                    canonicalRoot.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar),
                    StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException(
                    "Refusing to install JOY Media directly into filesystem root: " + resolvedInstall);
            }

            canonicalInstall = canonicalCombined.TrimEnd(
                Path.DirectorySeparatorChar,
                Path.AltDirectorySeparatorChar);

            string sysRoot = Environment.GetEnvironmentVariable("SystemRoot");
            if (!string.IsNullOrWhiteSpace(sysRoot))
            {
                string fullSysRoot = Path.GetFullPath(sysRoot)
                    .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                if (PathsOverlap(resolvedInstall, fullSysRoot) || PathsOverlap(canonicalInstall, fullSysRoot))
                {
                    throw new InvalidOperationException(
                        "Refusing to install JOY Media into a system directory: " + resolvedInstall);
                }
                if (Directory.Exists(fullSysRoot))
                {
                    string canonicalSysRoot = ResolveExistingFinalPath(fullSysRoot)
                        .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                    if (PathsOverlap(resolvedInstall, canonicalSysRoot) ||
                        PathsOverlap(canonicalInstall, canonicalSysRoot))
                    {
                        throw new InvalidOperationException(
                            "Refusing to install JOY Media into a system directory: " + resolvedInstall);
                    }
                }
            }

            string currentExe = Assembly.GetExecutingAssembly().Location;
            if (!string.IsNullOrEmpty(currentExe))
            {
                string fullExe = Path.GetFullPath(currentExe)
                    .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                if (string.Equals(fullExe, resolvedInstall, StringComparison.OrdinalIgnoreCase) ||
                    fullExe.StartsWith(resolvedInstall + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidOperationException(
                        "Refusing to run installer from inside the target installation directory: "
                        + resolvedInstall);
                }
                if (File.Exists(fullExe))
                {
                    string canonicalExe = ResolveExistingFinalPath(fullExe)
                        .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                    if (string.Equals(canonicalExe, canonicalInstall, StringComparison.OrdinalIgnoreCase) ||
                        canonicalExe.StartsWith(canonicalInstall + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                    {
                        throw new InvalidOperationException(
                            "Refusing to run installer from inside the target installation directory: "
                            + resolvedInstall);
                    }
                }
            }
        }

        private static List<string> BuildAncestorChain(string pathRoot, string resolvedTarget)
        {
            string trimmedRoot = pathRoot.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            string normalizedRoot = trimmedRoot.EndsWith(":", StringComparison.Ordinal)
                ? trimmedRoot + Path.DirectorySeparatorChar
                : trimmedRoot;

            List<string> chain = new List<string>();
            string cursor = resolvedTarget;
            while (!string.IsNullOrEmpty(cursor))
            {
                string trimmedCursor = cursor.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                if (string.Equals(trimmedCursor, trimmedRoot, StringComparison.OrdinalIgnoreCase))
                {
                    chain.Add(normalizedRoot);
                    break;
                }
                chain.Add(trimmedCursor);
                string parent = Path.GetDirectoryName(trimmedCursor);
                if (string.IsNullOrEmpty(parent) ||
                    string.Equals(parent, trimmedCursor, StringComparison.OrdinalIgnoreCase))
                {
                    chain.Add(normalizedRoot);
                    break;
                }
                cursor = parent;
            }
            chain.Reverse();
            return chain;
        }

        private static string CombinePathPreservingRoot(string basePath, string segment)
        {
            string trimmedBase = basePath.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            return trimmedBase + Path.DirectorySeparatorChar + segment;
        }

        private static bool PathsOverlap(string pathA, string pathB)
        {
            string a = pathA.Replace('/', '\\').TrimEnd('\\');
            string b = pathB.Replace('/', '\\').TrimEnd('\\');
            return string.Equals(a, b, StringComparison.OrdinalIgnoreCase) ||
                   a.StartsWith(b + "\\", StringComparison.OrdinalIgnoreCase) ||
                   b.StartsWith(a + "\\", StringComparison.OrdinalIgnoreCase);
        }

        private static string ResolveExistingFinalPath(string existingPath)
        {
            using (SafeFileHandle handle = CreateFileW(
                existingPath,
                0,
                FileShare.ReadWrite | FileShare.Delete,
                IntPtr.Zero,
                FileMode.Open,
                FileFlagBackupSemantics,
                IntPtr.Zero))
            {
                if (handle == null || handle.IsInvalid)
                {
                    throw new IOException(
                        "Unable to open path handle for canonical resolution: " + existingPath,
                        Marshal.GetHRForLastWin32Error());
                }
                StringBuilder sb = new StringBuilder(512);
                uint len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0);
                if (len >= sb.Capacity)
                {
                    sb = new StringBuilder((int)len + 1);
                    len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0);
                }
                if (len == 0)
                {
                    throw new IOException(
                        "Unable to resolve canonical path: " + existingPath,
                        Marshal.GetHRForLastWin32Error());
                }
                string raw = sb.ToString(0, (int)len);
                if (raw.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
                {
                    raw = @"\\" + raw.Substring(8);
                }
                else if (raw.StartsWith(@"\\?\", StringComparison.OrdinalIgnoreCase))
                {
                    raw = raw.Substring(4);
                }
                return raw;
            }
        }

        private static string ComputeInstallerMutexName(string canonicalInstall)
        {
            string normalized = canonicalInstall.Replace('/', '\\').TrimEnd('\\').ToLowerInvariant();
            byte[] utf8 = Encoding.UTF8.GetBytes(normalized);
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(utf8);
                StringBuilder hex = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++)
                {
                    hex.Append(hash[i].ToString("x2"));
                }
                return @"Local\JoyMediaInstaller_" + hex.ToString();
            }
        }

        private static void ProbeExistingLockFileNotHeld(string lockFilePath, string resolvedInstall)
        {
            FileAttributes attrs;
            if (!TryGetEntryAttributes(lockFilePath, out attrs))
            {
                return;
            }
            if ((attrs & FileAttributes.ReparsePoint) != 0 || (attrs & FileAttributes.Directory) != 0)
            {
                throw new InvalidOperationException(
                    "Refusing to modify installation directory with unsafe lock entry: " + lockFilePath);
            }
            try
            {
                using (FileStream probe = new FileStream(
                    lockFilePath,
                    FileMode.Open,
                    FileAccess.ReadWrite,
                    FileShare.None))
                {
                }
            }
            catch (IOException)
            {
                throw new InvalidOperationException(
                    "Another JOY Media installer is already modifying the installation directory: "
                    + resolvedInstall);
            }
            catch (UnauthorizedAccessException)
            {
                throw new InvalidOperationException(
                    "Another JOY Media installer is already modifying the installation directory: "
                    + resolvedInstall);
            }
        }

        private static FileStream AcquireDirectoryLockFile(string lockFilePath, string resolvedInstall)
        {
            FileAttributes attrs;
            if (TryGetEntryAttributes(lockFilePath, out attrs))
            {
                if ((attrs & FileAttributes.ReparsePoint) != 0 || (attrs & FileAttributes.Directory) != 0)
                {
                    throw new InvalidOperationException(
                        "Refusing to open unsafe installer lock entry: " + lockFilePath);
                }
            }
            try
            {
                return new FileStream(
                    lockFilePath,
                    FileMode.OpenOrCreate,
                    FileAccess.ReadWrite,
                    FileShare.None);
            }
            catch (IOException)
            {
                throw new InvalidOperationException(
                    "Another JOY Media installer is already modifying the installation directory: "
                    + resolvedInstall);
            }
            catch (UnauthorizedAccessException)
            {
                throw new InvalidOperationException(
                    "Another JOY Media installer is already modifying the installation directory: "
                    + resolvedInstall);
            }
        }

        private static bool TryGetEntryAttributes(string targetPath, out FileAttributes attrs)
        {
            try
            {
                attrs = File.GetAttributes(targetPath);
                return true;
            }
            catch (FileNotFoundException)
            {
                attrs = 0;
                return false;
            }
            catch (DirectoryNotFoundException)
            {
                attrs = 0;
                return false;
            }
        }

        private static bool IsRegularNonReparseRelativeFile(
            string rootDir,
            string relativePath,
            bool requireNonEmpty)
        {
            FileAttributes rootAttrs;
            if (!TryGetEntryAttributes(rootDir, out rootAttrs)) return false;
            if ((rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0)
            {
                return false;
            }

            string[] segments = relativePath.Split(
                new char[] { '/', '\\' },
                StringSplitOptions.RemoveEmptyEntries);
            if (segments.Length == 0) return false;

            string cursor = rootDir;
            for (int i = 0; i < segments.Length; i++)
            {
                if (!IsSafeSingleSegmentName(segments[i])) return false;
                cursor = Path.Combine(cursor, segments[i]);
                FileAttributes attrs;
                if (!TryGetEntryAttributes(cursor, out attrs)) return false;
                if ((attrs & FileAttributes.ReparsePoint) != 0) return false;

                if (i < segments.Length - 1)
                {
                    if ((attrs & FileAttributes.Directory) == 0) return false;
                }
                else
                {
                    if ((attrs & FileAttributes.Directory) != 0) return false;
                    if (requireNonEmpty)
                    {
                        FileInfo fi = new FileInfo(cursor);
                        if (!fi.Exists || fi.Length <= 0) return false;
                    }
                }
            }
            return true;
        }

        private static bool IsValidSemver(string version)
        {
            if (string.IsNullOrEmpty(version)) return false;
            int dashIdx = version.IndexOf('-');
            string corePart = dashIdx >= 0 ? version.Substring(0, dashIdx) : version;
            string[] coreSegments = corePart.Split('.');
            if (coreSegments.Length != 3) return false;
            for (int s = 0; s < 3; s++)
            {
                string part = coreSegments[s];
                if (part.Length == 0) return false;
                for (int i = 0; i < part.Length; i++)
                {
                    char c = part[i];
                    if (c < '0' || c > '9') return false;
                }
            }

            if (dashIdx >= 0)
            {
                string prePart = version.Substring(dashIdx + 1);
                if (prePart.Length == 0) return false;
                for (int i = 0; i < prePart.Length; i++)
                {
                    char c = prePart[i];
                    bool ok = (c >= 'A' && c <= 'Z') ||
                              (c >= 'a' && c <= 'z') ||
                              (c >= '0' && c <= '9') ||
                              c == '.' ||
                              c == '-';
                    if (!ok) return false;
                }
            }
            return true;
        }

        private static bool TryNormalizePackageMainEntry(
            string rawMain,
            out string normalizedAppRelativePath)
        {
            normalizedAppRelativePath = null;
            if (string.IsNullOrWhiteSpace(rawMain))
            {
                return false;
            }
            if (rawMain.IndexOf(':') >= 0 ||
                rawMain.IndexOf('\\') >= 0 ||
                rawMain[0] == '/' ||
                rawMain[rawMain.Length - 1] == '/')
            {
                return false;
            }
            for (int i = 0; i < rawMain.Length; i++)
            {
                if (rawMain[i] < 0x20)
                {
                    return false;
                }
            }
            string trimmed = rawMain.StartsWith("./", StringComparison.Ordinal)
                ? rawMain.Substring(2)
                : rawMain;
            if (string.IsNullOrEmpty(trimmed) || trimmed[0] == '/')
            {
                return false;
            }
            string[] segments = trimmed.Split('/');
            if (segments.Length == 0)
            {
                return false;
            }
            for (int s = 0; s < segments.Length; s++)
            {
                if (!IsSafeSingleSegmentName(segments[s]))
                {
                    return false;
                }
            }
            normalizedAppRelativePath = string.Join("/", segments);
            return true;
        }

        private static bool TryReadValidatedJoyPackageMain(
            string rootDir,
            string relativePath,
            out string candidateMainRelativePath)
        {
            candidateMainRelativePath = null;
            if (!IsRegularNonReparseRelativeFile(rootDir, relativePath, true))
            {
                return false;
            }
            try
            {
                string fullPath = RelativePathToOsPath(rootDir, relativePath);
                FileInfo fi = new FileInfo(fullPath);
                if (!fi.Exists || fi.Length <= 0 || fi.Length > MaxPackageJsonBytes)
                {
                    return false;
                }
                byte[] rawBytes;
                using (FileStream fs = new FileStream(
                    fullPath,
                    FileMode.Open,
                    FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete))
                {
                    if (fs.Length <= 0 || fs.Length > MaxPackageJsonBytes)
                    {
                        return false;
                    }
                    rawBytes = new byte[(int)fs.Length];
                    int offset = 0;
                    while (offset < rawBytes.Length)
                    {
                        int read = fs.Read(rawBytes, offset, rawBytes.Length - offset);
                        if (read <= 0) break;
                        offset += read;
                    }
                    if (offset != rawBytes.Length)
                    {
                        return false;
                    }
                }
                string jsonText = new UTF8Encoding(false, true).GetString(rawBytes);
                string pkgName;
                string pkgVersion;
                string pkgMain;
                if (!UpgradeJournal.TryParsePackageIdentity(jsonText, out pkgName, out pkgVersion, out pkgMain))
                {
                    return false;
                }
                bool validName =
                    string.Equals(pkgName, "@joy-media/desktop", StringComparison.Ordinal) ||
                    string.Equals(pkgName, "joy-media", StringComparison.Ordinal);
                if (!validName || !IsValidSemver(pkgVersion))
                {
                    return false;
                }
                string normalizedMain;
                if (!TryNormalizePackageMainEntry(pkgMain, out normalizedMain))
                {
                    return false;
                }
                candidateMainRelativePath = "resources/app/" + normalizedMain;
                return true;
            }
            catch
            {
                candidateMainRelativePath = null;
                return false;
            }
        }

        private static bool IsValidJoyAppPackageManifest(
            string rootDir,
            string relativePath,
            out string resolvedMainRelativePath)
        {
            resolvedMainRelativePath = null;
            string candidateRel;
            if (!TryReadValidatedJoyPackageMain(rootDir, relativePath, out candidateRel))
            {
                return false;
            }
            if (!IsRegularNonReparseRelativeFile(rootDir, candidateRel, true))
            {
                return false;
            }
            resolvedMainRelativePath = candidateRel;
            return true;
        }

        private static bool IsRelativeFileAllowedByJournalSet(
            string relativeFilePath,
            HashSet<string> allowedEntries)
        {
            if (allowedEntries == null)
            {
                return true;
            }
            if (allowedEntries.Contains(relativeFilePath))
            {
                return true;
            }
            string topSegment = GetFirstRelativeSegment(relativeFilePath);
            return !string.Equals(topSegment, relativeFilePath, StringComparison.OrdinalIgnoreCase) &&
                   allowedEntries.Contains(topSegment);
        }

        private static bool HasPositiveJoyInstallationEvidenceAcrossRoots(
            string preferredRoot,
            string fallbackRoot,
            HashSet<string> allowedEntries)
        {
            if (!IsRelativeFileAllowedByJournalSet(JoyExeRelativePath, allowedEntries))
            {
                return false;
            }
            bool exeInPreferred = !string.IsNullOrEmpty(preferredRoot) &&
                                  IsRegularNonReparseRelativeFile(preferredRoot, JoyExeRelativePath, true);
            bool exeInFallback = !string.IsNullOrEmpty(fallbackRoot) &&
                                 IsRegularNonReparseRelativeFile(fallbackRoot, JoyExeRelativePath, true);
            if (!exeInPreferred && !exeInFallback)
            {
                return false;
            }

            if (!IsRelativeFileAllowedByJournalSet(JoyAppPackageJsonRelativePath, allowedEntries))
            {
                return false;
            }
            string pkgRoot = null;
            if (!string.IsNullOrEmpty(preferredRoot) &&
                IsRegularNonReparseRelativeFile(preferredRoot, JoyAppPackageJsonRelativePath, true))
            {
                pkgRoot = preferredRoot;
            }
            else if (!string.IsNullOrEmpty(fallbackRoot) &&
                     IsRegularNonReparseRelativeFile(fallbackRoot, JoyAppPackageJsonRelativePath, true))
            {
                pkgRoot = fallbackRoot;
            }
            if (string.IsNullOrEmpty(pkgRoot))
            {
                return false;
            }

            string candidateMainRel;
            if (!TryReadValidatedJoyPackageMain(pkgRoot, JoyAppPackageJsonRelativePath, out candidateMainRel))
            {
                return false;
            }
            if (!IsRelativeFileAllowedByJournalSet(candidateMainRel, allowedEntries))
            {
                return false;
            }
            bool mainInPreferred = !string.IsNullOrEmpty(preferredRoot) &&
                                   IsRegularNonReparseRelativeFile(preferredRoot, candidateMainRel, true);
            bool mainInFallback = !string.IsNullOrEmpty(fallbackRoot) &&
                                  IsRegularNonReparseRelativeFile(fallbackRoot, candidateMainRel, true);
            return mainInPreferred || mainInFallback;
        }

        private static bool HasPositiveJoyInstallationEvidence(string rootDir)
        {
            return HasPositiveJoyInstallationEvidenceAcrossRoots(rootDir, rootDir, null);
        }

        private static bool HasJoyInstallationMarker(string installDir)
        {
            string pendingUninstallErr;
            if (!TryCheckNoPendingUninstallEntries(installDir, out pendingUninstallErr))
            {
                return false;
            }
            string journalPath = Path.Combine(installDir, JournalFileName);
            FileAttributes journalAttrs;
            if (TryGetEntryAttributes(journalPath, out journalAttrs))
            {
                UpgradeJournal validated;
                string reason;
                return TryValidateUpgradeJournal(installDir, out validated, out reason);
            }
            if (!HasPositiveJoyInstallationEvidence(installDir) &&
                !IsTransientOnlyFreshInstallState(installDir))
            {
                return false;
            }
            string controlErr;
            return TryValidateInstallControlEntries(installDir, null, true, false, out controlErr);
        }

        private static bool IsUninstallControlEntryName(string entryName)
        {
            return !string.IsNullOrEmpty(entryName) &&
                   entryName.StartsWith(UninstallControlPrefix, StringComparison.OrdinalIgnoreCase);
        }

        private static string FormatPendingUninstallRefusalMessage(string entryName, string entryPath)
        {
            if (string.Equals(entryName, UninstallJournalFileName, StringComparison.OrdinalIgnoreCase) ||
                entryName.StartsWith(UninstallJournalTempPrefix, StringComparison.OrdinalIgnoreCase) ||
                entryName.StartsWith(".joy-uninstall-journal.json.tmp", StringComparison.OrdinalIgnoreCase))
            {
                return "Refusing to install or upgrade JOY Media while a pending uninstall journal exists ('"
                    + entryName + "'); please finish the pending uninstall first: " + entryPath;
            }
            return "Refusing to install or upgrade JOY Media while an uninstall control entry exists ('"
                + entryName + "'); please finish the pending uninstall first: " + entryPath;
        }

        private static bool TryCheckNoPendingUninstallEntries(string installDir, out string failureReason)
        {
            failureReason = null;
            if (!Directory.Exists(installDir))
            {
                return true;
            }
            foreach (string childPath in Directory.GetFileSystemEntries(installDir))
            {
                string childName = Path.GetFileName(childPath);
                if (IsUninstallControlEntryName(childName))
                {
                    failureReason = FormatPendingUninstallRefusalMessage(childName, childPath);
                    return false;
                }
            }
            return true;
        }

        private static void AssertNoPendingUninstallEntries(string installDir)
        {
            string reason;
            if (!TryCheckNoPendingUninstallEntries(installDir, out reason))
            {
                throw new InvalidOperationException(reason);
            }
        }

        private static void AssertExistingDirectoryAdmissible(string installDir)
        {
            string[] existingEntries = Directory.GetFileSystemEntries(installDir);
            if (existingEntries.Length == 0)
            {
                return;
            }

            AssertNoPendingUninstallEntries(installDir);

            string journalPath = Path.Combine(installDir, JournalFileName);
            FileAttributes journalAttrs;
            if (TryGetEntryAttributes(journalPath, out journalAttrs))
            {
                UpgradeJournal validated;
                string reason;
                if (!TryValidateUpgradeJournal(installDir, out validated, out reason))
                {
                    throw new InvalidOperationException(
                        "Refusing to modify directory with invalid JOY upgrade journal ("
                        + reason + "): " + journalPath);
                }
                return;
            }

            if (HasPositiveJoyInstallationEvidence(installDir) ||
                IsTransientOnlyFreshInstallState(installDir))
            {
                AssertUpgradeControlEntriesWellFormed(installDir, null, true, false);
                return;
            }

            throw new InvalidOperationException(
                "Refusing to overwrite non-empty directory that is not an existing JOY Media installation: "
                + installDir);
        }

        private static bool IsLowerHex(string value, int expectedLength)
        {
            if (string.IsNullOrEmpty(value) || value.Length != expectedLength) return false;
            for (int i = 0; i < expectedLength; i++)
            {
                char c = value[i];
                if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')))
                {
                    return false;
                }
            }
            return true;
        }

        private static bool IsLowerHex32(string value)
        {
            return IsLowerHex(value, 32);
        }

        private static bool IsLowerHex64(string value)
        {
            return IsLowerHex(value, 64);
        }

        private static bool IsStageInternalWitnessName(string entryName)
        {
            if (string.IsNullOrEmpty(entryName)) return false;
            return string.Equals(entryName, StageFingerprintsFileName, StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(entryName, StageMovedDirName, StringComparison.OrdinalIgnoreCase);
        }

        private static bool IsDirectoryEntryFingerprintFormat(string digest)
        {
            if (string.IsNullOrEmpty(digest)) return false;
            if (digest.StartsWith("dir:sha256:", StringComparison.Ordinal))
            {
                return digest.Length == 75 && IsLowerHex64(digest.Substring(11));
            }
            if (digest.StartsWith("dir:", StringComparison.Ordinal))
            {
                return digest.Length == 68 && IsLowerHex64(digest.Substring(4));
            }
            return false;
        }

        private static bool IsValidEntryFingerprintFormat(string digest)
        {
            if (string.IsNullOrEmpty(digest)) return false;
            if (IsDirectoryEntryFingerprintFormat(digest))
            {
                return true;
            }
            if (digest.StartsWith("file:", StringComparison.Ordinal))
            {
                int secondColon = digest.IndexOf(':', 5);
                if (secondColon <= 5 || digest.Length != secondColon + 1 + 64)
                {
                    return false;
                }
                string lenText = digest.Substring(5, secondColon - 5);
                if (lenText.Length > 1 && lenText[0] == '0')
                {
                    return false;
                }
                for (int i = 0; i < lenText.Length; i++)
                {
                    if (lenText[i] < '0' || lenText[i] > '9') return false;
                }
                long parsedLen;
                if (!long.TryParse(lenText, NumberStyles.None, CultureInfo.InvariantCulture, out parsedLen) || parsedLen < 0)
                {
                    return false;
                }
                return IsLowerHex64(digest.Substring(secondColon + 1));
            }
            return false;
        }

        private static string BytesToLowerHex(byte[] hash)
        {
            StringBuilder hex = new StringBuilder(hash.Length * 2);
            for (int i = 0; i < hash.Length; i++)
            {
                hex.Append(hash[i].ToString("x2"));
            }
            return hex.ToString();
        }

        private static string ComputeFileSha256Hex(string filePath)
        {
            using (FileStream fs = new FileStream(
                filePath,
                FileMode.Open,
                FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete))
            using (SHA256 sha = SHA256.Create())
            {
                return BytesToLowerHex(sha.ComputeHash(fs));
            }
        }

        private static void CollectDirectoryManifestLines(
            string currentDir,
            string relativePrefix,
            List<string> lines)
        {
            foreach (string child in Directory.GetFileSystemEntries(currentDir))
            {
                FileAttributes attrs;
                if (!TryGetEntryAttributes(child, out attrs) || (attrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new InvalidOperationException(
                        "Missing or reparse entry encountered while computing tree fingerprint: " + child);
                }
                string childName = Path.GetFileName(child);
                string rel = string.IsNullOrEmpty(relativePrefix)
                    ? childName
                    : (relativePrefix + "/" + childName);
                string relLower = rel.ToLowerInvariant();
                if ((attrs & FileAttributes.Directory) != 0)
                {
                    lines.Add("D:" + relLower + "\n");
                    CollectDirectoryManifestLines(child, rel, lines);
                }
                else
                {
                    FileInfo fi = new FileInfo(child);
                    if (!fi.Exists || fi.Length < 0)
                    {
                        throw new InvalidOperationException("Missing file while computing fingerprint: " + child);
                    }
                    lines.Add(
                        "F:" + relLower + ":"
                        + fi.Length.ToString(CultureInfo.InvariantCulture) + ":"
                        + ComputeFileSha256Hex(child) + "\n");
                }
            }
        }

        private static string ComputeFileFingerprint(string filePath)
        {
            FileAttributes attrs;
            if (!TryGetEntryAttributes(filePath, out attrs) ||
                (attrs & FileAttributes.ReparsePoint) != 0 ||
                (attrs & FileAttributes.Directory) != 0)
            {
                throw new InvalidOperationException(
                    "Cannot compute file fingerprint for missing, directory, or reparse entry: " + filePath);
            }
            FileInfo fi = new FileInfo(filePath);
            if (!fi.Exists || fi.Length < 0)
            {
                throw new InvalidOperationException("Cannot fingerprint missing file: " + filePath);
            }
            return "file:"
                + fi.Length.ToString(CultureInfo.InvariantCulture)
                + ":" + ComputeFileSha256Hex(filePath);
        }

        private static string ComputeEntryFingerprintForExpectedFormat(string entryPath, string expectedDigest)
        {
            FileAttributes attrs;
            if (!TryGetEntryAttributes(entryPath, out attrs) || (attrs & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException(
                    "Cannot fingerprint missing or reparse entry: " + entryPath);
            }
            if ((attrs & FileAttributes.Directory) == 0)
            {
                return ComputeFileFingerprint(entryPath);
            }

            List<string> lines = new List<string>();
            CollectDirectoryManifestLines(entryPath, string.Empty, lines);
            lines.Sort(StringComparer.Ordinal);
            byte[] manifestBytes = Encoding.UTF8.GetBytes(string.Concat(lines));
            using (SHA256 sha = SHA256.Create())
            {
                string hex = BytesToLowerHex(sha.ComputeHash(manifestBytes));
                if (!string.IsNullOrEmpty(expectedDigest) &&
                    expectedDigest.StartsWith("dir:sha256:", StringComparison.Ordinal))
                {
                    return "dir:sha256:" + hex;
                }
                return "dir:" + hex;
            }
        }

        private static Dictionary<string, string> ComputeAndPersistStageFingerprints(
            string stageDir,
            List<string> stagedNames)
        {
            Dictionary<string, string> digests = new Dictionary<string, string>(StringComparer.Ordinal);
            for (int i = 0; i < stagedNames.Count; i++)
            {
                string relPath = stagedNames[i];
                if (!IsRegularNonReparseRelativeFile(stageDir, relPath, false))
                {
                    throw new InvalidOperationException(
                        "Cannot fingerprint missing, directory, or reparse staged file '" + relPath + "' in: " + stageDir);
                }
                digests[relPath] = ComputeFileFingerprint(RelativePathToOsPath(stageDir, relPath));
            }

            string witnessPath = Path.Combine(stageDir, StageFingerprintsFileName);
            FileAttributes existingAttrs;
            if (TryGetEntryAttributes(witnessPath, out existingAttrs))
            {
                if ((existingAttrs & FileAttributes.Directory) != 0 ||
                    (existingAttrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new InvalidOperationException(
                        "Unsafe stage fingerprint witness entry: " + witnessPath);
                }
                if ((existingAttrs & FileAttributes.ReadOnly) != 0)
                {
                    File.SetAttributes(witnessPath, existingAttrs & ~FileAttributes.ReadOnly);
                }
            }

            byte[] utf8 = new UTF8Encoding(false).GetBytes(
                UpgradeJournal.SerializeStringMapDocument(digests));
            using (FileStream fs = new FileStream(
                witnessPath,
                FileMode.Create,
                FileAccess.Write,
                FileShare.None))
            {
                fs.Write(utf8, 0, utf8.Length);
                fs.Flush(true);
            }
            File.SetAttributes(witnessPath, FileAttributes.ReadOnly);
            return digests;
        }

        private static void RecordStageMoveIntent(string stageDir, string relativeFilePath, string expectedDigest)
        {
            string movedDir = Path.Combine(stageDir, StageMovedDirName);
            Directory.CreateDirectory(movedDir);
            FileAttributes movedDirAttrs;
            if (!TryGetEntryAttributes(movedDir, out movedDirAttrs) ||
                (movedDirAttrs & FileAttributes.Directory) == 0 ||
                (movedDirAttrs & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException(
                    "Unsafe stage move-witness directory: " + movedDir);
            }

            EnsureNonReparseParentDirectory(movedDir, relativeFilePath);
            string markerPath = RelativePathToOsPath(movedDir, relativeFilePath);
            FileAttributes markerAttrs;
            if (TryGetEntryAttributes(markerPath, out markerAttrs))
            {
                if ((markerAttrs & FileAttributes.Directory) != 0 ||
                    (markerAttrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new InvalidOperationException(
                        "Unsafe stage move-witness entry: " + markerPath);
                }
                if ((markerAttrs & FileAttributes.ReadOnly) != 0)
                {
                    File.SetAttributes(markerPath, markerAttrs & ~FileAttributes.ReadOnly);
                }
            }

            byte[] markerBytes = new UTF8Encoding(false).GetBytes((expectedDigest ?? string.Empty) + "\n");
            using (FileStream fs = new FileStream(
                markerPath,
                FileMode.Create,
                FileAccess.Write,
                FileShare.None))
            {
                fs.Write(markerBytes, 0, markerBytes.Length);
                fs.Flush(true);
            }
        }

        private static void ClearStageMoveIntent(string stageDir, string relativeFilePath)
        {
            string movedDir = Path.Combine(stageDir, StageMovedDirName);
            FileAttributes movedAttrs;
            if (!TryGetEntryAttributes(movedDir, out movedAttrs))
            {
                return;
            }
            if ((movedAttrs & FileAttributes.ReparsePoint) != 0 ||
                (movedAttrs & FileAttributes.Directory) == 0)
            {
                throw new InvalidOperationException(
                    "Unsafe stage move-witness directory: " + movedDir);
            }

            DeleteScopedRelativeFileAndPruneAncestors(movedDir, relativeFilePath);
            if (Directory.Exists(movedDir) && Directory.GetFileSystemEntries(movedDir).Length == 0)
            {
                if ((movedAttrs & FileAttributes.ReadOnly) != 0)
                {
                    File.SetAttributes(movedDir, movedAttrs & ~FileAttributes.ReadOnly);
                }
                Directory.Delete(movedDir, false);
            }
        }

        private static bool IsJournalTempFileName(string entryName)
        {
            if (string.IsNullOrEmpty(entryName) ||
                !entryName.StartsWith(JournalTempPrefix, StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
            return IsLowerHex32(entryName.Substring(JournalTempPrefix.Length).ToLowerInvariant());
        }

        private static bool IsTokenPrefixedDirName(string entryName, string prefix)
        {
            if (string.IsNullOrEmpty(entryName) ||
                !entryName.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
            return IsLowerHex32(entryName.Substring(prefix.Length).ToLowerInvariant());
        }

        private static bool IsTransientOnlyFreshInstallState(string installDir)
        {
            FileAttributes rootAttrs;
            if (!TryGetEntryAttributes(installDir, out rootAttrs) ||
                (rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0)
            {
                return false;
            }

            string[] entries = Directory.GetFileSystemEntries(installDir);
            if (entries.Length == 0)
            {
                return false;
            }

            for (int i = 0; i < entries.Length; i++)
            {
                string entryPath = entries[i];
                string name = Path.GetFileName(entryPath);
                FileAttributes attrs;
                if (!TryGetEntryAttributes(entryPath, out attrs))
                {
                    return false;
                }
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    return false;
                }

                bool isDir = (attrs & FileAttributes.Directory) != 0;
                if (string.Equals(name, LockFileName, StringComparison.OrdinalIgnoreCase))
                {
                    if (isDir) return false;
                }
                else if (IsJournalTempFileName(name))
                {
                    if (isDir) return false;
                }
                else if (IsTokenPrefixedDirName(name, StageDirPrefix))
                {
                    if (!isDir) return false;
                }
                else if (IsTokenPrefixedDirName(name, BackupDirPrefix))
                {
                    if (!isDir || Directory.GetFileSystemEntries(entryPath).Length != 0)
                    {
                        return false;
                    }
                }
                else
                {
                    return false;
                }
            }
            return true;
        }

        private static int CompareCanonicalRelPaths(string a, string b)
        {
            int ci = StringComparer.OrdinalIgnoreCase.Compare(a, b);
            return ci != 0 ? ci : StringComparer.Ordinal.Compare(a, b);
        }

        private static string RelativePathToOsPath(string rootDir, string normalizedRelPath)
        {
            return Path.Combine(rootDir, normalizedRelPath.Replace('/', Path.DirectorySeparatorChar));
        }

        private static bool IsSafeNormalizedRelativeFilePath(string relPath, out string[] segments)
        {
            segments = null;
            if (string.IsNullOrEmpty(relPath) ||
                relPath.IndexOf('\\') >= 0 ||
                relPath.IndexOf(':') >= 0 ||
                relPath[0] == '/' ||
                relPath[relPath.Length - 1] == '/')
            {
                return false;
            }
            for (int i = 0; i < relPath.Length; i++)
            {
                if (relPath[i] < 0x20)
                {
                    return false;
                }
            }
            string[] parts = relPath.Split('/');
            if (parts.Length == 0)
            {
                return false;
            }
            for (int s = 0; s < parts.Length; s++)
            {
                if (string.IsNullOrEmpty(parts[s]) || !IsSafeSingleSegmentName(parts[s]))
                {
                    return false;
                }
            }
            if (IsReservedUpgradeControlName(parts[0]))
            {
                return false;
            }
            segments = parts;
            return true;
        }

        private static bool TryNormalizeRelativeInventoryPath(string rawPath, out string normalizedPath)
        {
            normalizedPath = null;
            if (string.IsNullOrEmpty(rawPath) || rawPath.IndexOf(':') >= 0)
            {
                return false;
            }
            for (int i = 0; i < rawPath.Length; i++)
            {
                if (rawPath[i] < 0x20)
                {
                    return false;
                }
            }
            string candidate = rawPath.Replace('\\', '/');
            string[] segments;
            if (!IsSafeNormalizedRelativeFilePath(candidate, out segments))
            {
                return false;
            }
            normalizedPath = string.Join("/", segments);
            return true;
        }

        private static void AddAncestorDirectoryPrefixes(string normalizedRelPath, HashSet<string> targetSet)
        {
            int slash = normalizedRelPath.IndexOf('/');
            while (slash > 0)
            {
                targetSet.Add(normalizedRelPath.Substring(0, slash));
                slash = normalizedRelPath.IndexOf('/', slash + 1);
            }
        }

        private static bool HasAnyAncestorInSet(string normalizedRelPath, HashSet<string> candidateSet, out string matchedAncestor)
        {
            matchedAncestor = null;
            int slash = normalizedRelPath.IndexOf('/');
            while (slash > 0)
            {
                string prefix = normalizedRelPath.Substring(0, slash);
                if (candidateSet.Contains(prefix))
                {
                    matchedAncestor = prefix;
                    return true;
                }
                slash = normalizedRelPath.IndexOf('/', slash + 1);
            }
            return false;
        }

        private static bool TryValidateUniqueRelativeFilePaths(
            List<string> names,
            out HashSet<string> uniqueSet,
            out HashSet<string> ancestorDirsSet,
            out string invalidReason)
        {
            uniqueSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            ancestorDirsSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            invalidReason = null;
            if (names == null)
            {
                invalidReason = "entry array is missing";
                return false;
            }
            for (int i = 0; i < names.Count; i++)
            {
                string item = names[i];
                string[] segments;
                if (!IsSafeNormalizedRelativeFilePath(item, out segments))
                {
                    invalidReason = "invalid or reserved payload entry path '" + (item ?? "<null>") + "'";
                    return false;
                }
                if (!uniqueSet.Add(item))
                {
                    invalidReason = "duplicate payload entry path '" + item + "'";
                    return false;
                }
                if (segments.Length > 1)
                {
                    string prefix = segments[0];
                    ancestorDirsSet.Add(prefix);
                    for (int s = 1; s < segments.Length - 1; s++)
                    {
                        prefix = prefix + "/" + segments[s];
                        ancestorDirsSet.Add(prefix);
                    }
                }
            }
            for (int i = 0; i < names.Count; i++)
            {
                string item = names[i];
                if (ancestorDirsSet.Contains(item))
                {
                    invalidReason = "payload entry '" + item + "' conflicts with ancestor directory prefix of another entry";
                    return false;
                }
            }
            return true;
        }

        private static bool TryValidateUniquePayloadNames(
            List<string> names,
            out HashSet<string> uniqueSet,
            out string invalidReason)
        {
            HashSet<string> unusedAncestors;
            return TryValidateUniqueRelativeFilePaths(names, out uniqueSet, out unusedAncestors, out invalidReason);
        }

        private static bool TryGetNonReparseRelativeEntryPresence(
            string rootDir,
            string normalizedRelPath,
            out bool exists,
            out bool isDirectory)
        {
            exists = false;
            isDirectory = false;
            FileAttributes rootAttrs;
            if (!TryGetEntryAttributes(rootDir, out rootAttrs))
            {
                return true;
            }
            if ((rootAttrs & FileAttributes.ReparsePoint) != 0 ||
                (rootAttrs & FileAttributes.Directory) == 0)
            {
                return false;
            }

            string[] segments = normalizedRelPath.Split('/');
            string cursor = rootDir;
            for (int i = 0; i < segments.Length; i++)
            {
                if (!IsSafeSingleSegmentName(segments[i]))
                {
                    return false;
                }
                cursor = Path.Combine(cursor, segments[i]);
                FileAttributes attrs;
                if (!TryGetEntryAttributes(cursor, out attrs))
                {
                    return true;
                }
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    return false;
                }
                if (i < segments.Length - 1)
                {
                    if ((attrs & FileAttributes.Directory) == 0)
                    {
                        return true;
                    }
                }
                else
                {
                    exists = true;
                    isDirectory = (attrs & FileAttributes.Directory) != 0;
                    return true;
                }
            }
            return true;
        }

        private static void CollectValidatedStagedRelativeFiles(
            string stageDir,
            out List<string> stagedNames,
            out HashSet<string> incomingFilesLower,
            out HashSet<string> incomingDirPrefixesLower)
        {
            FileAttributes stageAttrs;
            if (string.IsNullOrEmpty(stageDir) ||
                !TryGetEntryAttributes(stageDir, out stageAttrs) ||
                (stageAttrs & FileAttributes.Directory) == 0 ||
                (stageAttrs & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException(
                    "Staging directory is missing or is a symlink/junction: " + stageDir);
            }

            HashSet<string> declaredRelativeFiles;
            HashSet<string> allowedDirPrefixes;
            string manifestErr;
            if (!TryCollectManifestDeclaredRelativeFiles(
                Path.Combine(stageDir, HostCapabilitiesFileName),
                out declaredRelativeFiles,
                out allowedDirPrefixes,
                out manifestErr))
            {
                throw new InvalidOperationException(
                    "Staged host-capabilities.json failed validation: " + manifestErr);
            }

            List<string> collected = new List<string>();
            CollectStagedSubtreeFilesRecursive(
                stageDir,
                string.Empty,
                declaredRelativeFiles,
                allowedDirPrefixes,
                collected);

            string uniqueErr;
            if (!TryValidateUniqueRelativeFilePaths(
                collected,
                out incomingFilesLower,
                out incomingDirPrefixesLower,
                out uniqueErr))
            {
                throw new InvalidOperationException(
                    "Staged payload relative file inventory is invalid: " + uniqueErr);
            }

            if (collected.Count == 0 || !incomingFilesLower.Contains(HostCapabilitiesFileName))
            {
                throw new InvalidOperationException(
                    "Staged payload is missing verified host-capabilities.json.");
            }

            foreach (string declaredRel in declaredRelativeFiles)
            {
                if (!incomingFilesLower.Contains(declaredRel))
                {
                    throw new InvalidOperationException(
                        "Staged payload is missing declared file '" + declaredRel + "' from host-capabilities.json.");
                }
            }

            collected.Sort(CompareCanonicalRelPaths);
            stagedNames = collected;
        }

        private static void CollectStagedSubtreeFilesRecursive(
            string currentDir,
            string relativePrefix,
            HashSet<string> declaredRelativeFiles,
            HashSet<string> allowedDirPrefixes,
            List<string> collected)
        {
            foreach (string childPath in Directory.GetFileSystemEntries(currentDir))
            {
                FileAttributes attrs;
                if (!TryGetEntryAttributes(childPath, out attrs) ||
                    (attrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new InvalidOperationException(
                        "Staged payload contains missing or reparse entry: " + childPath);
                }

                string childName = Path.GetFileName(childPath);
                if (!IsSafeSingleSegmentName(childName))
                {
                    throw new InvalidOperationException(
                        "Staged payload contains unsafe entry name '" + childName + "': " + childPath);
                }

                if (string.IsNullOrEmpty(relativePrefix))
                {
                    if (IsStageInternalWitnessName(childName))
                    {
                        continue;
                    }
                    if (IsReservedUpgradeControlName(childName) ||
                        childName.StartsWith(".joy-", StringComparison.OrdinalIgnoreCase))
                    {
                        throw new InvalidOperationException(
                            "Staged payload contains reserved control entry '" + childName + "': " + childPath);
                    }
                }

                string rel = string.IsNullOrEmpty(relativePrefix)
                    ? childName
                    : (relativePrefix + "/" + childName);

                if ((attrs & FileAttributes.Directory) != 0)
                {
                    if (!allowedDirPrefixes.Contains(rel))
                    {
                        throw new InvalidOperationException(
                            "Staged payload contains undeclared directory '" + rel + "'.");
                    }
                    int beforeCount = collected.Count;
                    CollectStagedSubtreeFilesRecursive(
                        childPath,
                        rel,
                        declaredRelativeFiles,
                        allowedDirPrefixes,
                        collected);
                    if (collected.Count == beforeCount)
                    {
                        throw new InvalidOperationException(
                            "Staged payload contains empty directory '" + rel + "'.");
                    }
                }
                else
                {
                    if (!declaredRelativeFiles.Contains(rel))
                    {
                        throw new InvalidOperationException(
                            "Staged payload contains undeclared file '" + rel + "'.");
                    }
                    collected.Add(rel);
                }
            }
        }

        private static HashSet<string> ResolvePriorOwnedFilesSet(
            string installDir,
            string normalizedMainRel)
        {
            FileAttributes rootAttrs;
            if (string.IsNullOrEmpty(installDir) ||
                !TryGetEntryAttributes(installDir, out rootAttrs) ||
                (rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException(
                    "Installation directory is missing or is a symlink/junction: " + installDir);
            }

            string[] mainSegments;
            if (!IsSafeNormalizedRelativeFilePath(normalizedMainRel, out mainSegments) ||
                mainSegments[0].StartsWith(".joy-", StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException(
                    "Existing installation main entrypoint relative path is invalid: "
                    + (normalizedMainRel ?? "<null>"));
            }

            List<string> hostCapDeclared;
            bool hasHostCap = TryReadPriorInventoryDeclaredFiles(
                Path.Combine(installDir, HostCapabilitiesFileName),
                HostCapabilitiesFileName,
                out hostCapDeclared);

            List<string> receiptDeclared;
            bool hasReceipt = TryReadPriorInventoryDeclaredFiles(
                Path.Combine(installDir, InstallReceiptFileName),
                InstallReceiptFileName,
                out receiptDeclared);

            HashSet<string> owned = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < OwnedRootMetadataAndShims.Length; i++)
            {
                owned.Add(OwnedRootMetadataAndShims[i]);
            }
            owned.Add(normalizedMainRel);

            if (hasHostCap || hasReceipt)
            {
                if (hasHostCap)
                {
                    for (int i = 0; i < hostCapDeclared.Count; i++)
                    {
                        owned.Add(hostCapDeclared[i]);
                    }
                }
                if (hasReceipt)
                {
                    for (int i = 0; i < receiptDeclared.Count; i++)
                    {
                        owned.Add(receiptDeclared[i]);
                    }
                }
            }
            else
            {
                for (int i = 0; i < RequiredPayloadFiles.Length; i++)
                {
                    owned.Add(RequiredPayloadFiles[i]);
                }
                for (int i = 0; i < LegacyAdditionalFixedOwnedFiles.Length; i++)
                {
                    owned.Add(LegacyAdditionalFixedOwnedFiles[i]);
                }
            }

            return owned;
        }

        private static bool TryReadPriorInventoryDeclaredFiles(
            string inventoryPath,
            string label,
            out List<string> declaredPaths)
        {
            declaredPaths = null;
            FileAttributes attrs;
            if (!TryGetEntryAttributes(inventoryPath, out attrs))
            {
                return false;
            }
            if ((attrs & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException(
                    "Existing installation " + label + " is a symlink or reparse point: " + inventoryPath);
            }
            if ((attrs & FileAttributes.Directory) != 0)
            {
                throw new InvalidOperationException(
                    "Existing installation " + label + " is a directory instead of a regular file: " + inventoryPath);
            }

            FileInfo fi = new FileInfo(inventoryPath);
            if (!fi.Exists || fi.Length <= 0)
            {
                throw new InvalidOperationException(
                    "Existing installation " + label + " is empty: " + inventoryPath);
            }
            if (fi.Length > MaxInventoryJsonBytes)
            {
                throw new InvalidOperationException(
                    "Existing installation " + label + " exceeds maximum allowed size: " + inventoryPath);
            }

            string jsonText;
            try
            {
                jsonText = File.ReadAllText(inventoryPath, new UTF8Encoding(false, true));
            }
            catch (Exception ex)
            {
                throw new InvalidOperationException(
                    "Existing installation " + label + " could not be read as valid UTF-8 JSON: " + inventoryPath,
                    ex);
            }

            List<string> rawPaths;
            if (!UpgradeJournal.TryParseInventoryFilePaths(jsonText, out rawPaths) ||
                rawPaths == null ||
                rawPaths.Count == 0)
            {
                throw new InvalidOperationException(
                    "Existing installation " + label + " is malformed or lacks a non-empty files array: "
                    + inventoryPath);
            }

            List<string> validated = new List<string>(rawPaths.Count);
            for (int i = 0; i < rawPaths.Count; i++)
            {
                string raw = rawPaths[i];
                string[] segments;
                if (!IsSafeNormalizedRelativeFilePath(raw, out segments) ||
                    segments[0].StartsWith(".joy-", StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidOperationException(
                        "Existing installation " + label + " declares invalid or reserved file path '"
                        + (raw ?? "<null>") + "': " + inventoryPath);
                }
                validated.Add(string.Join("/", segments));
            }

            HashSet<string> uniqueSet;
            HashSet<string> ancestorSet;
            string listErr;
            if (!TryValidateUniqueRelativeFilePaths(validated, out uniqueSet, out ancestorSet, out listErr))
            {
                throw new InvalidOperationException(
                    "Existing installation " + label + " has inconsistent declared file paths ("
                    + listErr + "): " + inventoryPath);
            }

            declaredPaths = validated;
            return true;
        }

        private static void ScanLiveInstallTreeForUpgrade(
            string installDir,
            string activeStageDirName,
            HashSet<string> priorOwnedByLower,
            out List<string> ownedPresentRelFiles,
            out List<string> unownedPresentRelFiles,
            out List<string> allLiveRelDirs,
            out HashSet<string> ownedLiveAncestorDirsLower)
        {
            FileAttributes rootAttrs;
            if (string.IsNullOrEmpty(installDir) ||
                !TryGetEntryAttributes(installDir, out rootAttrs) ||
                (rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException(
                    "Installation directory is missing or is a symlink/junction: " + installDir);
            }

            ownedPresentRelFiles = new List<string>();
            unownedPresentRelFiles = new List<string>();
            allLiveRelDirs = new List<string>();
            ownedLiveAncestorDirsLower = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            ScanLiveInstallSubtreeRecursive(
                installDir,
                string.Empty,
                activeStageDirName,
                priorOwnedByLower,
                ownedPresentRelFiles,
                unownedPresentRelFiles,
                allLiveRelDirs,
                ownedLiveAncestorDirsLower);
        }

        private static void ScanLiveInstallSubtreeRecursive(
            string currentDir,
            string relativePrefix,
            string activeStageDirName,
            HashSet<string> priorOwnedByLower,
            List<string> ownedPresentRelFiles,
            List<string> unownedPresentRelFiles,
            List<string> allLiveRelDirs,
            HashSet<string> ownedLiveAncestorDirsLower)
        {
            foreach (string childPath in Directory.GetFileSystemEntries(currentDir))
            {
                string childName = Path.GetFileName(childPath);
                if (string.IsNullOrEmpty(relativePrefix) && IsUninstallControlEntryName(childName))
                {
                    throw new InvalidOperationException(
                        FormatPendingUninstallRefusalMessage(childName, childPath));
                }

                FileAttributes attrs;
                if (!TryGetEntryAttributes(childPath, out attrs))
                {
                    continue;
                }
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new InvalidOperationException(
                        "Refusing to upgrade installation directory containing symlink or junction (reparse entry): "
                        + childPath);
                }
                if (!IsSafeSingleSegmentName(childName))
                {
                    throw new InvalidOperationException(
                        "Installation directory contains unsafe entry name '" + childName + "': " + childPath);
                }

                bool isDir = (attrs & FileAttributes.Directory) != 0;
                if (string.IsNullOrEmpty(relativePrefix))
                {
                    if (string.Equals(childName, LockFileName, StringComparison.OrdinalIgnoreCase))
                    {
                        if (isDir)
                        {
                            throw new InvalidOperationException(
                                "Refusing to modify installation directory with directory lock entry: " + childPath);
                        }
                        continue;
                    }
                    if (!string.IsNullOrEmpty(activeStageDirName) &&
                        string.Equals(childName, activeStageDirName, StringComparison.OrdinalIgnoreCase))
                    {
                        if (!isDir)
                        {
                            throw new InvalidOperationException(
                                "Active upgrade staging path is not a directory: " + childPath);
                        }
                        continue;
                    }
                    if (childName.StartsWith(BackupDirPrefix, StringComparison.OrdinalIgnoreCase) &&
                        childName.Length > BackupDirPrefix.Length)
                    {
                        if (!isDir)
                        {
                            throw new InvalidOperationException(
                                "Refusing to modify installation directory with unsafe backup entry: " + childPath);
                        }
                        AssertNoReparsePointsRecursive(childPath, false);
                        continue;
                    }
                    if (IsJournalTempFileName(childName))
                    {
                        if (isDir)
                        {
                            throw new InvalidOperationException(
                                "Refusing to modify installation directory with directory at journal temp path: " + childPath);
                        }
                        continue;
                    }
                    if (IsReservedUpgradeControlName(childName))
                    {
                        throw new InvalidOperationException(
                            "Refusing to modify installation directory with unexpected control entry '"
                            + childName + "': " + childPath);
                    }
                }

                string rel = string.IsNullOrEmpty(relativePrefix)
                    ? childName
                    : (relativePrefix + "/" + childName);

                if (isDir)
                {
                    allLiveRelDirs.Add(rel);
                    ScanLiveInstallSubtreeRecursive(
                        childPath,
                        rel,
                        activeStageDirName,
                        priorOwnedByLower,
                        ownedPresentRelFiles,
                        unownedPresentRelFiles,
                        allLiveRelDirs,
                        ownedLiveAncestorDirsLower);
                }
                else
                {
                    if (priorOwnedByLower != null && priorOwnedByLower.Contains(rel))
                    {
                        ownedPresentRelFiles.Add(rel);
                        AddAncestorDirectoryPrefixes(rel, ownedLiveAncestorDirsLower);
                    }
                    else
                    {
                        unownedPresentRelFiles.Add(rel);
                    }
                }
            }
        }

        private static void AssertNoUnownedInstallCollisions(
            string installDir,
            List<string> unownedPresentRelFiles,
            List<string> allLiveRelDirs,
            HashSet<string> ownedLiveAncestorDirsLower,
            HashSet<string> incomingFilesLower,
            HashSet<string> incomingDirPrefixesLower)
        {
            if (unownedPresentRelFiles != null)
            {
                for (int i = 0; i < unownedPresentRelFiles.Count; i++)
                {
                    string unownedRel = unownedPresentRelFiles[i];
                    if (incomingFilesLower.Contains(unownedRel))
                    {
                        throw new InvalidOperationException(
                            "Refusing to overwrite unowned file '" + unownedRel
                            + "' in installation directory: " + installDir);
                    }
                    if (incomingDirPrefixesLower.Contains(unownedRel))
                    {
                        throw new InvalidOperationException(
                            "Refusing to replace unowned file '" + unownedRel
                            + "' with incoming directory in installation directory: " + installDir);
                    }
                    string collidingIncomingFile;
                    if (HasAnyAncestorInSet(unownedRel, incomingFilesLower, out collidingIncomingFile))
                    {
                        throw new InvalidOperationException(
                            "Refusing to replace directory '" + collidingIncomingFile
                            + "' containing unowned file '" + unownedRel
                            + "' with incoming file in installation directory: " + installDir);
                    }
                }
            }

            if (allLiveRelDirs != null)
            {
                for (int i = 0; i < allLiveRelDirs.Count; i++)
                {
                    string liveDir = allLiveRelDirs[i];
                    if (ownedLiveAncestorDirsLower != null && ownedLiveAncestorDirsLower.Contains(liveDir))
                    {
                        continue;
                    }
                    if (incomingFilesLower.Contains(liveDir))
                    {
                        throw new InvalidOperationException(
                            "Refusing to overwrite unowned directory '" + liveDir
                            + "' with incoming file in installation directory: " + installDir);
                    }
                    string collidingAncestorFile;
                    if (HasAnyAncestorInSet(liveDir, incomingFilesLower, out collidingAncestorFile))
                    {
                        throw new InvalidOperationException(
                            "Refusing to overwrite directory '" + collidingAncestorFile
                            + "' containing unowned subdirectory '" + liveDir
                            + "' with incoming file in installation directory: " + installDir);
                    }
                }
            }
        }

        private static void EnsureNonReparseParentDirectory(string rootDir, string relativePath)
        {
            FileAttributes rootAttrs;
            if (string.IsNullOrEmpty(rootDir) ||
                !TryGetEntryAttributes(rootDir, out rootAttrs) ||
                (rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException(
                    "Target root directory is missing or is a symlink/junction: " + rootDir);
            }

            string[] segments;
            if (!IsSafeNormalizedRelativeFilePath(relativePath, out segments))
            {
                throw new InvalidOperationException(
                    "Refusing to create parent directories for unsafe relative path '"
                    + (relativePath ?? "<null>") + "'.");
            }

            string cursor = rootDir;
            for (int i = 0; i < segments.Length - 1; i++)
            {
                cursor = Path.Combine(cursor, segments[i]);
                FileAttributes attrs;
                if (TryGetEntryAttributes(cursor, out attrs))
                {
                    if ((attrs & FileAttributes.ReparsePoint) != 0)
                    {
                        throw new InvalidOperationException(
                            "Refusing to traverse symlink or junction directory segment: " + cursor);
                    }
                    if ((attrs & FileAttributes.Directory) == 0)
                    {
                        throw new InvalidOperationException(
                            "Expected directory segment but found regular file: " + cursor);
                    }
                }
                else
                {
                    Directory.CreateDirectory(cursor);
                    if (!TryGetEntryAttributes(cursor, out attrs) ||
                        (attrs & FileAttributes.Directory) == 0 ||
                        (attrs & FileAttributes.ReparsePoint) != 0)
                    {
                        throw new InvalidOperationException(
                            "Created parent directory segment failed non-reparse verification: " + cursor);
                    }
                }
            }
        }

        private static void MoveRegularNonReparseRelativeFile(
            string sourceRoot,
            string destRoot,
            string relativePath)
        {
            FileAttributes srcRootAttrs;
            if (string.IsNullOrEmpty(sourceRoot) ||
                !TryGetEntryAttributes(sourceRoot, out srcRootAttrs) ||
                (srcRootAttrs & FileAttributes.Directory) == 0 ||
                (srcRootAttrs & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException(
                    "Source root directory is missing or is a symlink/junction: " + sourceRoot);
            }

            string[] segments;
            if (!IsSafeNormalizedRelativeFilePath(relativePath, out segments))
            {
                throw new InvalidOperationException(
                    "Refusing to move unsafe relative file path '" + (relativePath ?? "<null>") + "'.");
            }

            string srcCursor = sourceRoot;
            for (int i = 0; i < segments.Length; i++)
            {
                srcCursor = Path.Combine(srcCursor, segments[i]);
                FileAttributes segAttrs;
                if (!TryGetEntryAttributes(srcCursor, out segAttrs))
                {
                    throw new FileNotFoundException(
                        "Expected regular source file does not exist: " + srcCursor,
                        srcCursor);
                }
                if ((segAttrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new InvalidOperationException(
                        "Refusing to move symlink or junction entry: " + srcCursor);
                }
                if (i < segments.Length - 1)
                {
                    if ((segAttrs & FileAttributes.Directory) == 0)
                    {
                        throw new InvalidOperationException(
                            "Expected source directory segment while moving '" + relativePath + "': " + srcCursor);
                    }
                }
                else
                {
                    if ((segAttrs & FileAttributes.Directory) != 0)
                    {
                        throw new InvalidOperationException(
                            "Expected regular file but found directory while moving '" + relativePath + "': "
                            + srcCursor);
                    }
                }
            }

            EnsureNonReparseParentDirectory(destRoot, relativePath);
            string destFilePath = RelativePathToOsPath(destRoot, relativePath);
            FileAttributes destAttrs;
            if (TryGetEntryAttributes(destFilePath, out destAttrs))
            {
                throw new InvalidOperationException(
                    "Refusing to move file onto existing destination entry: " + destFilePath);
            }

            File.Move(srcCursor, destFilePath);
        }

        private static void MoveJournaledEntryBetweenRoots(
            string sourceRoot,
            string destRoot,
            string relativePath)
        {
            string[] segments;
            if (!IsSafeNormalizedRelativeFilePath(relativePath, out segments))
            {
                throw new InvalidOperationException(
                    "Refusing to move unsafe journaled relative path '" + (relativePath ?? "<null>") + "'.");
            }

            bool srcExists;
            bool srcIsDir;
            if (!TryGetNonReparseRelativeEntryPresence(sourceRoot, relativePath, out srcExists, out srcIsDir))
            {
                throw new InvalidOperationException(
                    "Refusing to move symlink or reparse journaled entry '" + relativePath + "'.");
            }
            if (!srcExists)
            {
                throw new FileNotFoundException(
                    "Journaled source entry is missing: " + RelativePathToOsPath(sourceRoot, relativePath));
            }

            if (!srcIsDir)
            {
                MoveRegularNonReparseRelativeFile(sourceRoot, destRoot, relativePath);
                return;
            }

            if (segments.Length != 1)
            {
                throw new InvalidOperationException(
                    "Refusing to move multi-segment directory journal entry '" + relativePath + "'.");
            }

            string sourceDirPath = Path.Combine(sourceRoot, segments[0]);
            string destDirPath = Path.Combine(destRoot, segments[0]);
            EnsureNonReparseParentDirectory(destRoot, relativePath);
            AssertNoReparsePointsRecursive(sourceDirPath, false);

            FileAttributes destAttrs;
            if (TryGetEntryAttributes(destDirPath, out destAttrs))
            {
                throw new InvalidOperationException(
                    "Refusing to move directory onto existing destination entry: " + destDirPath);
            }

            MoveEntry(sourceDirPath, destDirPath);
        }

        private static void PruneEmptyNonReparseAncestorDirectories(
            string rootDir,
            string relativePath)
        {
            if (string.IsNullOrEmpty(relativePath))
            {
                return;
            }
            PruneEmptyNonReparseAncestorDirectories(rootDir, new string[] { relativePath });
        }

        private static void PruneEmptyNonReparseAncestorDirectories(
            string rootDir,
            IEnumerable<string> relativePaths)
        {
            if (string.IsNullOrEmpty(rootDir) || relativePaths == null)
            {
                return;
            }

            FileAttributes rootAttrs;
            if (!TryGetEntryAttributes(rootDir, out rootAttrs))
            {
                return;
            }
            if ((rootAttrs & FileAttributes.ReparsePoint) != 0 ||
                (rootAttrs & FileAttributes.Directory) == 0)
            {
                throw new InvalidOperationException(
                    "Refusing to prune ancestor directories under unsafe root: " + rootDir);
            }

            HashSet<string> ancestorSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string rel in relativePaths)
            {
                if (string.IsNullOrEmpty(rel))
                {
                    continue;
                }
                string[] segments;
                if (!IsSafeNormalizedRelativeFilePath(rel, out segments) || segments.Length <= 1)
                {
                    continue;
                }
                AddAncestorDirectoryPrefixes(rel, ancestorSet);
            }

            if (ancestorSet.Count == 0)
            {
                return;
            }

            List<string> ancestors = new List<string>(ancestorSet);
            ancestors.Sort(delegate(string a, string b)
            {
                int lenCmp = b.Length.CompareTo(a.Length);
                return lenCmp != 0 ? lenCmp : CompareCanonicalRelPaths(a, b);
            });

            for (int i = 0; i < ancestors.Count; i++)
            {
                string dirRel = ancestors[i];
                string[] dirSegments = dirRel.Split('/');
                string cursor = rootDir;
                bool allSegmentsPresentDirs = true;
                for (int s = 0; s < dirSegments.Length; s++)
                {
                    cursor = Path.Combine(cursor, dirSegments[s]);
                    FileAttributes segAttrs;
                    if (!TryGetEntryAttributes(cursor, out segAttrs))
                    {
                        allSegmentsPresentDirs = false;
                        break;
                    }
                    if ((segAttrs & FileAttributes.ReparsePoint) != 0)
                    {
                        throw new InvalidOperationException(
                            "Refusing to prune symlink or junction ancestor directory: " + cursor);
                    }
                    if ((segAttrs & FileAttributes.Directory) == 0)
                    {
                        allSegmentsPresentDirs = false;
                        break;
                    }
                }

                if (!allSegmentsPresentDirs)
                {
                    continue;
                }

                if (Directory.GetFileSystemEntries(cursor).Length == 0)
                {
                    ClearReadOnlyDirectoryAttributeIfNeeded(cursor);
                    Directory.Delete(cursor, false);
                }
            }
        }

        private static bool IsLegacyManagedReplaceDefault(string relName)
        {
            return string.Equals(relName, "resources", StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(relName, "bin", StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(relName, "locales", StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(relName, "uninstall.cmd", StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(relName, "joy.cmd", StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(relName, "joy-media.cmd", StringComparison.OrdinalIgnoreCase);
        }

        private static bool TryGetNonReparseEntryPresence(
            string targetPath,
            out bool exists,
            out bool isDirectory)
        {
            exists = false;
            isDirectory = false;
            FileAttributes attrs;
            if (!TryGetEntryAttributes(targetPath, out attrs))
            {
                return true;
            }
            if ((attrs & FileAttributes.ReparsePoint) != 0)
            {
                return false;
            }
            exists = true;
            isDirectory = (attrs & FileAttributes.Directory) != 0;
            return true;
        }

        private static string GetFirstRelativeSegment(string relativePath)
        {
            int idx = relativePath.IndexOfAny(new char[] { '/', '\\' });
            return idx >= 0 ? relativePath.Substring(0, idx) : relativePath;
        }

        private static bool TryValidateUpgradeJournal(
            string installDir,
            out UpgradeJournal validatedJournal,
            out string failureReason)
        {
            validatedJournal = null;
            failureReason = null;

            if (!IsRegularNonReparseRelativeFile(installDir, JournalFileName, true))
            {
                failureReason = "journal entry is missing, empty, or unsafe";
                return false;
            }

            UpgradeJournal parsed;
            try
            {
                string journalText = File.ReadAllText(Path.Combine(installDir, JournalFileName), Encoding.UTF8);
                if (!UpgradeJournal.TryParse(journalText, out parsed) || parsed == null)
                {
                    failureReason = "journal JSON failed strict schema parsing";
                    return false;
                }
            }
            catch (Exception ex)
            {
                failureReason = "unable to read journal: " + ex.Message;
                return false;
            }

            if (parsed.SchemaVersion != 1)
            {
                failureReason = "unsupported journal schemaVersion";
                return false;
            }
            if (!string.Equals(parsed.Product, "joy-media", StringComparison.Ordinal))
            {
                failureReason = "unexpected journal product";
                return false;
            }
            bool isFresh = string.Equals(parsed.Mode, "fresh", StringComparison.Ordinal);
            bool isUpgrade = string.Equals(parsed.Mode, "upgrade", StringComparison.Ordinal);
            if (!isFresh && !isUpgrade)
            {
                failureReason = "invalid journal mode";
                return false;
            }

            bool isStaging = string.Equals(parsed.Phase, "staging", StringComparison.Ordinal);
            bool isSwapping = string.Equals(parsed.Phase, "swapping", StringComparison.Ordinal);
            bool isCommitted = string.Equals(parsed.Phase, "committed", StringComparison.Ordinal);
            if (!isStaging && !isSwapping && !isCommitted)
            {
                failureReason = "invalid journal phase";
                return false;
            }

            if (!IsLowerHex32(parsed.Token))
            {
                failureReason = "invalid journal token";
                return false;
            }
            if (!string.Equals(parsed.StageDir, StageDirPrefix + parsed.Token, StringComparison.Ordinal))
            {
                failureReason = "stageDir does not match token";
                return false;
            }
            if (!string.Equals(parsed.BackupDir, BackupDirPrefix + parsed.Token, StringComparison.Ordinal))
            {
                failureReason = "backupDir does not match token";
                return false;
            }

            HashSet<string> stageSet;
            HashSet<string> stageAncestorDirs;
            HashSet<string> replaceSet;
            HashSet<string> replaceAncestorDirs;
            HashSet<string> preExistingSet;
            HashSet<string> preExistingAncestorDirs;
            string listErr;
            if (!TryValidateUniqueRelativeFilePaths(parsed.StageEntries, out stageSet, out stageAncestorDirs, out listErr))
            {
                failureReason = "stageEntries invalid: " + listErr;
                return false;
            }
            if (!TryValidateUniqueRelativeFilePaths(parsed.ReplaceNames, out replaceSet, out replaceAncestorDirs, out listErr))
            {
                failureReason = "replaceNames invalid: " + listErr;
                return false;
            }
            if (!TryValidateUniqueRelativeFilePaths(parsed.PreExistingNames, out preExistingSet, out preExistingAncestorDirs, out listErr))
            {
                failureReason = "preExistingNames invalid: " + listErr;
                return false;
            }

            if (isFresh && parsed.PreExistingNames.Count != 0)
            {
                failureReason = "fresh journal must have empty preExistingNames";
                return false;
            }

            if (parsed.StageDigests == null)
            {
                failureReason = "stageDigests map is missing";
                return false;
            }
            bool hasLegacyDirStageEntry = false;
            if (isStaging)
            {
                if (!isFresh ||
                    parsed.StageEntries.Count != 0 ||
                    parsed.StageDigests.Count != 0 ||
                    parsed.ReplaceNames.Count != 0 ||
                    parsed.PreExistingNames.Count != 0)
                {
                    failureReason = "staging journal is only valid for empty fresh staging state";
                    return false;
                }
            }
            else
            {
                if (parsed.StageEntries.Count == 0 || parsed.ReplaceNames.Count == 0)
                {
                    failureReason = "non-staging journal must declare non-empty stageEntries and replaceNames";
                    return false;
                }
                if (parsed.StageDigests.Count != parsed.StageEntries.Count)
                {
                    failureReason = "stageDigests count does not match stageEntries";
                    return false;
                }
                for (int i = 0; i < parsed.StageEntries.Count; i++)
                {
                    string sEntry = parsed.StageEntries[i];
                    string sDigest;
                    if (!parsed.StageDigests.TryGetValue(sEntry, out sDigest) ||
                        !IsValidEntryFingerprintFormat(sDigest))
                    {
                        failureReason = "stageDigests missing or malformed digest for '" + sEntry + "'";
                        return false;
                    }
                    if (IsDirectoryEntryFingerprintFormat(sDigest))
                    {
                        if (sEntry.IndexOf('/') >= 0)
                        {
                            failureReason = "multi-segment stageEntries item '" + sEntry + "' cannot use a directory digest";
                            return false;
                        }
                        hasLegacyDirStageEntry = true;
                    }
                }
                if (isUpgrade && parsed.PreExistingNames.Count == 0)
                {
                    failureReason = "upgrade journal must declare non-empty preExistingNames";
                    return false;
                }
                for (int i = 0; i < parsed.StageEntries.Count; i++)
                {
                    if (!replaceSet.Contains(parsed.StageEntries[i]))
                    {
                        failureReason = "stageEntries must be a subset of replaceNames";
                        return false;
                    }
                }
                for (int i = 0; i < parsed.PreExistingNames.Count; i++)
                {
                    if (!replaceSet.Contains(parsed.PreExistingNames[i]))
                    {
                        failureReason = "preExistingNames must be a subset of replaceNames";
                        return false;
                    }
                }
                for (int i = 0; i < parsed.ReplaceNames.Count; i++)
                {
                    string repName = parsed.ReplaceNames[i];
                    if (!stageSet.Contains(repName) &&
                        !preExistingSet.Contains(repName) &&
                        !(hasLegacyDirStageEntry && IsLegacyManagedReplaceDefault(repName)))
                    {
                        failureReason = "replaceNames entry '" + repName + "' is outside stageEntries and preExistingNames";
                        return false;
                    }
                }
            }

            string stagePath = Path.Combine(installDir, parsed.StageDir);
            string backupPath = Path.Combine(installDir, parsed.BackupDir);
            bool stageExists;
            bool stageIsDir;
            if (!TryGetNonReparseEntryPresence(stagePath, out stageExists, out stageIsDir) ||
                (stageExists && !stageIsDir))
            {
                failureReason = "stageDir is not a regular non-reparse directory";
                return false;
            }
            bool backupExists;
            bool backupIsDir;
            if (!TryGetNonReparseEntryPresence(backupPath, out backupExists, out backupIsDir) ||
                (backupExists && !backupIsDir))
            {
                failureReason = "backupDir is not a regular non-reparse directory";
                return false;
            }

            if (!TryValidateInstallControlEntries(
                installDir,
                parsed.StageDir,
                false,
                true,
                out failureReason))
            {
                return false;
            }

            if (isCommitted)
            {
                try
                {
                    ValidatePayloadDirectory(installDir, "Committed JOY Media directory", false);
                }
                catch (Exception ex)
                {
                    failureReason = "committed installation failed payload validation: " + ex.Message;
                    return false;
                }

                if (backupExists &&
                    !TryValidateBackupTreeClosure(
                        backupPath,
                        isFresh,
                        preExistingSet,
                        preExistingAncestorDirs,
                        hasLegacyDirStageEntry,
                        out failureReason))
                {
                    return false;
                }
                if (stageExists &&
                    !TryValidateStageTreeClosure(
                        stagePath,
                        stageSet,
                        stageAncestorDirs,
                        parsed.StageDigests,
                        out failureReason))
                {
                    return false;
                }

                validatedJournal = parsed;
                return true;
            }

            if (isFresh && isStaging)
            {
                if (backupExists && Directory.GetFileSystemEntries(backupPath).Length != 0)
                {
                    failureReason = "fresh staging journal cannot have non-empty backupDir";
                    return false;
                }
                if (stageExists)
                {
                    try
                    {
                        AssertNoReparsePointsRecursive(stagePath, false);
                    }
                    catch (Exception ex)
                    {
                        failureReason = "reparse entry present in fresh stageDir: " + ex.Message;
                        return false;
                    }
                }
                foreach (string entryPath in Directory.GetFileSystemEntries(installDir))
                {
                    string name = Path.GetFileName(entryPath);
                    bool entryExists;
                    bool entryIsDir;
                    if (!TryGetNonReparseEntryPresence(entryPath, out entryExists, out entryIsDir))
                    {
                        failureReason = "reparse entry present in fresh staging directory";
                        return false;
                    }
                    if (string.Equals(name, LockFileName, StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(name, JournalFileName, StringComparison.OrdinalIgnoreCase) ||
                        IsJournalTempFileName(name))
                    {
                        if (entryIsDir)
                        {
                            failureReason = "control file is a directory";
                            return false;
                        }
                    }
                    else if (string.Equals(name, parsed.StageDir, StringComparison.OrdinalIgnoreCase))
                    {
                        if (!entryIsDir)
                        {
                            failureReason = "stage entry is not a directory";
                            return false;
                        }
                    }
                    else if (string.Equals(name, parsed.BackupDir, StringComparison.OrdinalIgnoreCase))
                    {
                        if (!entryIsDir || Directory.GetFileSystemEntries(entryPath).Length != 0)
                        {
                            failureReason = "fresh backup entry is non-empty or not a directory";
                            return false;
                        }
                    }
                    else
                    {
                        failureReason = "non-transient entry '" + name + "' present alongside fresh staging journal";
                        return false;
                    }
                }

                validatedJournal = parsed;
                return true;
            }

            if (isFresh && isSwapping)
            {
                if (backupExists && Directory.GetFileSystemEntries(backupPath).Length != 0)
                {
                    failureReason = "fresh swapping journal cannot have non-empty backupDir";
                    return false;
                }
                if (!TryValidateFreshSwappingInstallTree(
                    installDir,
                    parsed.StageDir,
                    parsed.BackupDir,
                    stageSet,
                    stageAncestorDirs,
                    parsed.StageDigests,
                    out failureReason))
                {
                    return false;
                }

                if (!TryValidateSwappingStageEvidence(
                    installDir,
                    stagePath,
                    backupPath,
                    parsed,
                    stageSet,
                    stageAncestorDirs,
                    preExistingSet,
                    preExistingAncestorDirs,
                    true,
                    out failureReason))
                {
                    return false;
                }

                if (!HasPositiveJoyInstallationEvidenceAcrossRoots(installDir, stagePath, stageSet))
                {
                    failureReason = "fresh swapping state lacks verified positive JOY payload evidence";
                    return false;
                }

                validatedJournal = parsed;
                return true;
            }

            // mode == "upgrade" && phase == "swapping"
            if (!backupExists)
            {
                failureReason = "upgrade swapping journal requires existing backupDir";
                return false;
            }
            if (!TryValidateBackupTreeClosure(
                backupPath,
                false,
                preExistingSet,
                preExistingAncestorDirs,
                hasLegacyDirStageEntry,
                out failureReason))
            {
                return false;
            }

            try
            {
                AssertNoReparsePointsRecursive(installDir, true);
            }
            catch (Exception ex)
            {
                failureReason = "installDir contains unsafe reparse entry: " + ex.Message;
                return false;
            }

            for (int i = 0; i < parsed.PreExistingNames.Count; i++)
            {
                string preName = parsed.PreExistingNames[i];
                bool inBackup;
                bool inBackupDir;
                bool inInstall;
                bool inInstallDir;
                if (!TryGetNonReparseRelativeEntryPresence(backupPath, preName, out inBackup, out inBackupDir) ||
                    !TryGetNonReparseRelativeEntryPresence(installDir, preName, out inInstall, out inInstallDir))
                {
                    failureReason = "reparse entry for preExistingNames item '" + preName + "'";
                    return false;
                }
                if (inBackup && inBackupDir && !(hasLegacyDirStageEntry && preName.IndexOf('/') < 0))
                {
                    failureReason = "backupDir entry '" + preName + "' cannot be a directory in file-granular journal";
                    return false;
                }
                bool inInstallMatchesOwnedType = inInstall &&
                    (!inInstallDir || (hasLegacyDirStageEntry && preName.IndexOf('/') < 0));
                if (inInstall && inInstallDir && !inInstallMatchesOwnedType && !stageAncestorDirs.Contains(preName))
                {
                    failureReason = "installDir contains unexpected directory at preExistingNames file path '" + preName + "'";
                    return false;
                }
                if (!inBackup && !inInstallMatchesOwnedType)
                {
                    failureReason = "preExistingNames entry '" + preName + "' is missing from both installDir and backupDir";
                    return false;
                }
                if (!stageSet.Contains(preName) && inBackup && inInstallMatchesOwnedType)
                {
                    failureReason = "non-staged preExistingNames entry '" + preName + "' cannot exist in both backupDir and installDir";
                    return false;
                }
            }

            if (!TryValidateSwappingStageEvidence(
                installDir,
                stagePath,
                backupPath,
                parsed,
                stageSet,
                stageAncestorDirs,
                preExistingSet,
                preExistingAncestorDirs,
                false,
                out failureReason))
            {
                return false;
            }

            if (!HasPositiveJoyInstallationEvidenceAcrossRoots(backupPath, installDir, preExistingSet))
            {
                failureReason = "upgrade journal lacks verified positive JOY installation evidence in backupDir/installDir";
                return false;
            }

            for (int i = 0; i < parsed.ReplaceNames.Count; i++)
            {
                string repName = parsed.ReplaceNames[i];
                bool liveExists;
                bool liveIsDir;
                if (!TryGetNonReparseRelativeEntryPresence(installDir, repName, out liveExists, out liveIsDir))
                {
                    failureReason = "reparse entry in installDir for '" + repName + "'";
                    return false;
                }
                if (!preExistingSet.Contains(repName) && !stageSet.Contains(repName) && liveExists)
                {
                    failureReason = "replaceNames entry '" + repName + "' exists in installDir without stage or pre-existing ownership";
                    return false;
                }
            }

            validatedJournal = parsed;
            return true;
        }

        private static bool IsLegacyDirectoryStageEntry(
            string relPath,
            Dictionary<string, string> stageDigests)
        {
            string digest;
            return stageDigests != null &&
                   relPath.IndexOf('/') < 0 &&
                   stageDigests.TryGetValue(relPath, out digest) &&
                   IsDirectoryEntryFingerprintFormat(digest);
        }

        private static bool TryValidateBackupTreeClosure(
            string backupPath,
            bool isFresh,
            HashSet<string> preExistingSet,
            HashSet<string> preExistingAncestorDirs,
            bool allowLegacyTopDirs,
            out string failureReason)
        {
            failureReason = null;
            if (isFresh)
            {
                if (Directory.GetFileSystemEntries(backupPath).Length != 0)
                {
                    failureReason = "fresh journal cannot have non-empty backupDir";
                    return false;
                }
                return true;
            }
            return TryValidateBackupSubtreeRecursive(
                backupPath,
                string.Empty,
                preExistingSet,
                preExistingAncestorDirs,
                allowLegacyTopDirs,
                out failureReason);
        }

        private static bool TryValidateBackupSubtreeRecursive(
            string currentDir,
            string relativePrefix,
            HashSet<string> preExistingSet,
            HashSet<string> preExistingAncestorDirs,
            bool allowLegacyTopDirs,
            out string failureReason)
        {
            failureReason = null;
            foreach (string childPath in Directory.GetFileSystemEntries(currentDir))
            {
                bool exists;
                bool isDir;
                if (!TryGetNonReparseEntryPresence(childPath, out exists, out isDir))
                {
                    failureReason = "backupDir contains unsafe reparse entry";
                    return false;
                }
                if (!exists)
                {
                    continue;
                }
                string childName = Path.GetFileName(childPath);
                if (!IsSafeSingleSegmentName(childName))
                {
                    failureReason = "backupDir contains unsafe entry name '" + childName + "'";
                    return false;
                }
                string rel = string.IsNullOrEmpty(relativePrefix)
                    ? childName
                    : (relativePrefix + "/" + childName);
                if (isDir)
                {
                    if (allowLegacyTopDirs && string.IsNullOrEmpty(relativePrefix) && preExistingSet.Contains(rel))
                    {
                        try
                        {
                            AssertNoReparsePointsRecursive(childPath, false);
                        }
                        catch (Exception ex)
                        {
                            failureReason = "backupDir contains unsafe reparse entry: " + ex.Message;
                            return false;
                        }
                    }
                    else if (preExistingAncestorDirs.Contains(rel))
                    {
                        if (!TryValidateBackupSubtreeRecursive(
                            childPath,
                            rel,
                            preExistingSet,
                            preExistingAncestorDirs,
                            allowLegacyTopDirs,
                            out failureReason))
                        {
                            return false;
                        }
                    }
                    else
                    {
                        failureReason = "backupDir contains untracked directory '" + rel + "'";
                        return false;
                    }
                }
                else
                {
                    if (!preExistingSet.Contains(rel))
                    {
                        failureReason = "backupDir contains untracked entry '" + rel + "'";
                        return false;
                    }
                }
            }
            return true;
        }

        private static bool TryValidateMovedWitnessSubtreeRecursive(
            string currentDir,
            string relativePrefix,
            HashSet<string> stageSet,
            HashSet<string> stageAncestorDirs,
            out string failureReason)
        {
            failureReason = null;
            foreach (string movedChild in Directory.GetFileSystemEntries(currentDir))
            {
                bool movedExists;
                bool movedIsDir;
                if (!TryGetNonReparseEntryPresence(movedChild, out movedExists, out movedIsDir))
                {
                    failureReason = ".joy-moved contains unsafe reparse entry";
                    return false;
                }
                if (!movedExists)
                {
                    continue;
                }
                string movedName = Path.GetFileName(movedChild);
                if (!IsSafeSingleSegmentName(movedName))
                {
                    failureReason = ".joy-moved contains unsafe entry name '" + movedName + "'";
                    return false;
                }
                string rel = string.IsNullOrEmpty(relativePrefix)
                    ? movedName
                    : (relativePrefix + "/" + movedName);
                if (movedIsDir)
                {
                    if (!stageAncestorDirs.Contains(rel))
                    {
                        failureReason = ".joy-moved contains untracked directory '" + rel + "'";
                        return false;
                    }
                    if (!TryValidateMovedWitnessSubtreeRecursive(
                        movedChild,
                        rel,
                        stageSet,
                        stageAncestorDirs,
                        out failureReason))
                    {
                        return false;
                    }
                }
                else if (!stageSet.Contains(rel))
                {
                    failureReason = ".joy-moved contains untracked marker '" + rel + "'";
                    return false;
                }
            }
            return true;
        }

        private static bool TryValidateStageTreeClosure(
            string stagePath,
            HashSet<string> stageSet,
            HashSet<string> stageAncestorDirs,
            Dictionary<string, string> stageDigests,
            out string failureReason)
        {
            return TryValidateStageSubtreeRecursive(
                stagePath,
                string.Empty,
                stageSet,
                stageAncestorDirs,
                stageDigests,
                out failureReason);
        }

        private static bool TryValidateStageSubtreeRecursive(
            string currentDir,
            string relativePrefix,
            HashSet<string> stageSet,
            HashSet<string> stageAncestorDirs,
            Dictionary<string, string> stageDigests,
            out string failureReason)
        {
            failureReason = null;
            foreach (string stgChild in Directory.GetFileSystemEntries(currentDir))
            {
                bool stgChildExists;
                bool stgChildDir;
                if (!TryGetNonReparseEntryPresence(stgChild, out stgChildExists, out stgChildDir))
                {
                    failureReason = "stageDir contains unsafe reparse entry";
                    return false;
                }
                if (!stgChildExists)
                {
                    continue;
                }
                string stgName = Path.GetFileName(stgChild);
                if (string.IsNullOrEmpty(relativePrefix))
                {
                    if (string.Equals(stgName, StageFingerprintsFileName, StringComparison.OrdinalIgnoreCase))
                    {
                        if (stgChildDir)
                        {
                            failureReason = ".joy-stage-fingerprints.json cannot be a directory";
                            return false;
                        }
                        continue;
                    }
                    if (string.Equals(stgName, StageMovedDirName, StringComparison.OrdinalIgnoreCase))
                    {
                        if (!stgChildDir)
                        {
                            failureReason = ".joy-moved must be a directory";
                            return false;
                        }
                        if (!TryValidateMovedWitnessSubtreeRecursive(
                            stgChild,
                            string.Empty,
                            stageSet,
                            stageAncestorDirs,
                            out failureReason))
                        {
                            return false;
                        }
                        continue;
                    }
                }

                if (!IsSafeSingleSegmentName(stgName))
                {
                    failureReason = "stageDir contains unsafe entry '" + stgName + "'";
                    return false;
                }
                string rel = string.IsNullOrEmpty(relativePrefix)
                    ? stgName
                    : (relativePrefix + "/" + stgName);
                if (stgChildDir)
                {
                    if (string.IsNullOrEmpty(relativePrefix) &&
                        stageSet.Contains(rel) &&
                        IsLegacyDirectoryStageEntry(rel, stageDigests))
                    {
                        try
                        {
                            AssertNoReparsePointsRecursive(stgChild, false);
                        }
                        catch (Exception ex)
                        {
                            failureReason = "stageDir contains unsafe reparse entry: " + ex.Message;
                            return false;
                        }
                    }
                    else if (stageAncestorDirs.Contains(rel))
                    {
                        if (!TryValidateStageSubtreeRecursive(
                            stgChild,
                            rel,
                            stageSet,
                            stageAncestorDirs,
                            stageDigests,
                            out failureReason))
                        {
                            return false;
                        }
                    }
                    else
                    {
                        failureReason = "stageDir contains untracked directory '" + rel + "'";
                        return false;
                    }
                }
                else if (!stageSet.Contains(rel))
                {
                    failureReason = "stageDir contains untracked entry '" + rel + "'";
                    return false;
                }
            }
            return true;
        }

        private static bool TryValidateFreshSwappingInstallTree(
            string installDir,
            string activeStageDirName,
            string activeBackupDirName,
            HashSet<string> stageSet,
            HashSet<string> stageAncestorDirs,
            Dictionary<string, string> stageDigests,
            out string failureReason)
        {
            failureReason = null;
            foreach (string entryPath in Directory.GetFileSystemEntries(installDir))
            {
                string name = Path.GetFileName(entryPath);
                bool entryExists;
                bool entryIsDir;
                if (!TryGetNonReparseEntryPresence(entryPath, out entryExists, out entryIsDir))
                {
                    failureReason = "reparse entry present in fresh swapping directory";
                    return false;
                }
                if (!entryExists)
                {
                    continue;
                }
                if (string.Equals(name, LockFileName, StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(name, JournalFileName, StringComparison.OrdinalIgnoreCase) ||
                    IsJournalTempFileName(name))
                {
                    if (entryIsDir)
                    {
                        failureReason = "control file is a directory";
                        return false;
                    }
                }
                else if (string.Equals(name, activeStageDirName, StringComparison.OrdinalIgnoreCase) ||
                         string.Equals(name, activeBackupDirName, StringComparison.OrdinalIgnoreCase))
                {
                    if (!entryIsDir)
                    {
                        failureReason = "stage/backup entry is not a directory";
                        return false;
                    }
                }
                else if (entryIsDir)
                {
                    if (stageSet.Contains(name) && IsLegacyDirectoryStageEntry(name, stageDigests))
                    {
                        try
                        {
                            AssertNoReparsePointsRecursive(entryPath, false);
                        }
                        catch (Exception ex)
                        {
                            failureReason = "reparse entry present in fresh swapping directory: " + ex.Message;
                            return false;
                        }
                    }
                    else if (stageAncestorDirs.Contains(name))
                    {
                        if (!TryValidateFreshSwappingNestedSubtree(
                            entryPath,
                            name,
                            stageSet,
                            stageAncestorDirs,
                            out failureReason))
                        {
                            return false;
                        }
                    }
                    else
                    {
                        failureReason = "unrelated directory '" + name + "' present alongside fresh swapping journal";
                        return false;
                    }
                }
                else if (!stageSet.Contains(name))
                {
                    failureReason = "unrelated entry '" + name + "' present alongside fresh swapping journal";
                    return false;
                }
            }
            return true;
        }

        private static bool TryValidateFreshSwappingNestedSubtree(
            string currentDir,
            string relativePrefix,
            HashSet<string> stageSet,
            HashSet<string> stageAncestorDirs,
            out string failureReason)
        {
            failureReason = null;
            foreach (string childPath in Directory.GetFileSystemEntries(currentDir))
            {
                bool exists;
                bool isDir;
                if (!TryGetNonReparseEntryPresence(childPath, out exists, out isDir))
                {
                    failureReason = "reparse entry present in fresh swapping directory";
                    return false;
                }
                if (!exists)
                {
                    continue;
                }
                string childName = Path.GetFileName(childPath);
                string rel = relativePrefix + "/" + childName;
                if (isDir)
                {
                    if (!stageAncestorDirs.Contains(rel))
                    {
                        failureReason = "unrelated directory '" + rel + "' present alongside fresh swapping journal";
                        return false;
                    }
                    if (!TryValidateFreshSwappingNestedSubtree(
                        childPath,
                        rel,
                        stageSet,
                        stageAncestorDirs,
                        out failureReason))
                    {
                        return false;
                    }
                }
                else if (!stageSet.Contains(rel))
                {
                    failureReason = "unrelated entry '" + rel + "' present alongside fresh swapping journal";
                    return false;
                }
            }
            return true;
        }

        private static bool TryValidateSwappingStageEvidence(
            string installDir,
            string stagePath,
            string backupPath,
            UpgradeJournal parsed,
            HashSet<string> stageSet,
            HashSet<string> stageAncestorDirs,
            HashSet<string> preExistingSet,
            HashSet<string> preExistingAncestorDirs,
            bool isFresh,
            out string failureReason)
        {
            failureReason = null;
            bool stageExists;
            bool stageIsDir;
            if (!TryGetNonReparseEntryPresence(stagePath, out stageExists, out stageIsDir) ||
                !stageExists ||
                !stageIsDir)
            {
                failureReason = "swapping journal requires existing non-reparse stageDir";
                return false;
            }

            if (!IsRegularNonReparseRelativeFile(stagePath, StageFingerprintsFileName, true))
            {
                failureReason = "stageDir is missing valid .joy-stage-fingerprints.json witness";
                return false;
            }

            Dictionary<string, string> witnessDigests;
            try
            {
                string witnessJson = File.ReadAllText(
                    Path.Combine(stagePath, StageFingerprintsFileName),
                    Encoding.UTF8);
                if (!UpgradeJournal.TryParseStringMapDocument(witnessJson, out witnessDigests) ||
                    witnessDigests == null)
                {
                    failureReason = ".joy-stage-fingerprints.json failed strict parsing";
                    return false;
                }
            }
            catch (Exception ex)
            {
                failureReason = "unable to read .joy-stage-fingerprints.json: " + ex.Message;
                return false;
            }

            if (witnessDigests.Count != parsed.StageEntries.Count ||
                parsed.StageDigests.Count != parsed.StageEntries.Count)
            {
                failureReason = ".joy-stage-fingerprints.json entry count does not match stageEntries";
                return false;
            }

            for (int i = 0; i < parsed.StageEntries.Count; i++)
            {
                string sName = parsed.StageEntries[i];
                string journalDigest;
                string witnessDigest;
                if (!parsed.StageDigests.TryGetValue(sName, out journalDigest) ||
                    !witnessDigests.TryGetValue(sName, out witnessDigest) ||
                    !string.Equals(journalDigest, witnessDigest, StringComparison.Ordinal))
                {
                    failureReason = "stage fingerprint witness mismatch for '" + sName + "'";
                    return false;
                }
            }

            if (!TryValidateStageTreeClosure(
                stagePath,
                stageSet,
                stageAncestorDirs,
                parsed.StageDigests,
                out failureReason))
            {
                return false;
            }

            for (int i = 0; i < parsed.StageEntries.Count; i++)
            {
                string sName = parsed.StageEntries[i];
                string expectedDigest = parsed.StageDigests[sName];
                bool expectDirectory = IsDirectoryEntryFingerprintFormat(expectedDigest);
                string stageEntryPath = RelativePathToOsPath(stagePath, sName);
                string installEntryPath = RelativePathToOsPath(installDir, sName);
                bool inStage;
                bool inStageDir;
                bool inInstall;
                bool inInstallDir;
                if (!TryGetNonReparseRelativeEntryPresence(stagePath, sName, out inStage, out inStageDir) ||
                    !TryGetNonReparseRelativeEntryPresence(installDir, sName, out inInstall, out inInstallDir))
                {
                    failureReason = "reparse entry for staged item '" + sName + "'";
                    return false;
                }

                if (inStage && (inStageDir != expectDirectory))
                {
                    failureReason = "staged entry '" + sName + "' kind does not match journal digest format";
                    return false;
                }

                if (inStage)
                {
                    bool liveTargetPresent = inInstall &&
                        (expectDirectory ? inInstallDir : !inInstallDir);
                    if (inInstall && !expectDirectory && inInstallDir && !preExistingAncestorDirs.Contains(sName))
                    {
                        failureReason = "installDir contains unexpected directory colliding with staged file '" + sName + "'";
                        return false;
                    }
                    if (isFresh || !preExistingSet.Contains(sName))
                    {
                        if (liveTargetPresent)
                        {
                            failureReason = "staged entry '" + sName + "' exists in both stageDir and installDir";
                            return false;
                        }
                    }
                    else
                    {
                        bool inBackup;
                        bool inBackupDir;
                        if (!TryGetNonReparseRelativeEntryPresence(backupPath, sName, out inBackup, out inBackupDir))
                        {
                            failureReason = "reparse entry in backupDir for '" + sName + "'";
                            return false;
                        }
                        if (inBackup == liveTargetPresent)
                        {
                            failureReason = "staged preExisting entry '" + sName + "' has inconsistent backup/install presence while present in stageDir";
                            return false;
                        }
                    }

                    string actualStageDigest;
                    try
                    {
                        actualStageDigest = ComputeEntryFingerprintForExpectedFormat(stageEntryPath, expectedDigest);
                    }
                    catch (Exception ex)
                    {
                        failureReason = "unable to fingerprint staged entry '" + sName + "': " + ex.Message;
                        return false;
                    }
                    if (!string.Equals(actualStageDigest, expectedDigest, StringComparison.Ordinal))
                    {
                        failureReason = "staged entry '" + sName + "' failed cryptographic fingerprint verification";
                        return false;
                    }
                }
                else
                {
                    if (!inInstall || (inInstallDir != expectDirectory))
                    {
                        failureReason = "staged entry '" + sName + "' is missing from both stageDir and installDir";
                        return false;
                    }
                    if (!IsRegularNonReparseRelativeFile(stagePath, StageMovedDirName + "/" + sName, false))
                    {
                        failureReason = "live entry '" + sName + "' lacks .joy-moved witness in stageDir";
                        return false;
                    }
                    if (!isFresh && preExistingSet.Contains(sName))
                    {
                        bool inBackup;
                        bool inBackupDir;
                        if (!TryGetNonReparseRelativeEntryPresence(backupPath, sName, out inBackup, out inBackupDir) ||
                            !inBackup)
                        {
                            failureReason = "preExisting entry '" + sName + "' is absent from stageDir and backupDir";
                            return false;
                        }
                    }

                    string actualInstallDigest;
                    try
                    {
                        actualInstallDigest = ComputeEntryFingerprintForExpectedFormat(installEntryPath, expectedDigest);
                    }
                    catch (Exception ex)
                    {
                        failureReason = "unable to fingerprint live entry '" + sName + "': " + ex.Message;
                        return false;
                    }
                    if (!string.Equals(actualInstallDigest, expectedDigest, StringComparison.Ordinal))
                    {
                        failureReason = "live entry '" + sName + "' does not match staged cryptographic fingerprint";
                        return false;
                    }
                }
            }

            if (!stageSet.Contains(HostCapabilitiesFileName))
            {
                failureReason = "stageEntries must include host-capabilities.json";
                return false;
            }
            string manifestRoot = IsRegularNonReparseRelativeFile(stagePath, HostCapabilitiesFileName, true)
                ? stagePath
                : installDir;
            HashSet<string> declaredRelativeFiles;
            HashSet<string> allowedDirPrefixes;
            string manifestErr;
            if (!TryCollectManifestDeclaredRelativeFiles(
                Path.Combine(manifestRoot, HostCapabilitiesFileName),
                out declaredRelativeFiles,
                out allowedDirPrefixes,
                out manifestErr))
            {
                failureReason = "staged host-capabilities.json failed validation: " + manifestErr;
                return false;
            }
            for (int i = 0; i < parsed.StageEntries.Count; i++)
            {
                string sName = parsed.StageEntries[i];
                bool isLegacyDir = IsLegacyDirectoryStageEntry(sName, parsed.StageDigests);
                bool declared = isLegacyDir
                    ? allowedDirPrefixes.Contains(sName)
                    : declaredRelativeFiles.Contains(sName);
                if (!declared)
                {
                    failureReason = "stageEntries item '" + sName + "' is not declared in verified host-capabilities.json";
                    return false;
                }
            }

            return true;
        }

        private static void RetireKnownStageDirectory(string stagePath, List<string> stageEntries)
        {
            bool stgExists;
            bool stgIsDir;
            if (!TryGetNonReparseEntryPresence(stagePath, out stgExists, out stgIsDir))
            {
                throw new InvalidOperationException(
                    "Refusing to retire symlink or reparse stage directory: " + stagePath);
            }
            if (!stgExists)
            {
                return;
            }
            if (!stgIsDir)
            {
                throw new InvalidOperationException(
                    "Refusing to retire non-directory entry at stage path: " + stagePath);
            }

            DeleteRegularNonReparseFileIfExists(Path.Combine(stagePath, StageFingerprintsFileName));

            if (stageEntries != null)
            {
                for (int i = 0; i < stageEntries.Count; i++)
                {
                    string rel = stageEntries[i];
                    ClearStageMoveIntent(stagePath, rel);
                    RetireExplicitScopedEntryAndPruneAncestors(stagePath, rel);
                }
            }

            string movedDir = Path.Combine(stagePath, StageMovedDirName);
            bool movedExists;
            bool movedIsDir;
            if (!TryGetNonReparseEntryPresence(movedDir, out movedExists, out movedIsDir))
            {
                throw new InvalidOperationException(
                    "Refusing to retire reparse .joy-moved witness path: " + movedDir);
            }
            if (movedExists)
            {
                if (!movedIsDir)
                {
                    throw new InvalidOperationException(
                        "Refusing to retire non-directory .joy-moved witness path: " + movedDir);
                }
                ClearReadOnlyDirectoryAttributeIfNeeded(movedDir);
                Directory.Delete(movedDir, false);
            }

            ClearReadOnlyDirectoryAttributeIfNeeded(stagePath);
            Directory.Delete(stagePath, false);
        }

        private static void RetireExplicitBackupDirectory(string backupPath, List<string> backupEntries)
        {
            bool bakExists;
            bool bakIsDir;
            if (!TryGetNonReparseEntryPresence(backupPath, out bakExists, out bakIsDir))
            {
                throw new InvalidOperationException(
                    "Refusing to retire symlink or reparse backup directory: " + backupPath);
            }
            if (!bakExists)
            {
                return;
            }
            if (!bakIsDir)
            {
                throw new InvalidOperationException(
                    "Refusing to retire non-directory entry at backup path: " + backupPath);
            }

            if (backupEntries != null)
            {
                for (int i = 0; i < backupEntries.Count; i++)
                {
                    RetireExplicitScopedEntryAndPruneAncestors(backupPath, backupEntries[i]);
                }
            }

            ClearReadOnlyDirectoryAttributeIfNeeded(backupPath);
            Directory.Delete(backupPath, false);
        }

        private static void RetireExplicitScopedEntryAndPruneAncestors(string rootDir, string normalizedRelPath)
        {
            string[] segments = normalizedRelPath.Split('/');
            string cursor = rootDir;
            for (int i = 0; i < segments.Length; i++)
            {
                cursor = Path.Combine(cursor, segments[i]);
                FileAttributes attrs;
                if (!TryGetEntryAttributes(cursor, out attrs))
                {
                    PruneEmptyNonReparseAncestorDirectories(rootDir, normalizedRelPath);
                    return;
                }
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new InvalidOperationException(
                        "Refusing to remove symlink or junction entry during retirement: " + cursor);
                }
                if (i < segments.Length - 1)
                {
                    if ((attrs & FileAttributes.Directory) == 0)
                    {
                        throw new InvalidOperationException(
                            "Expected directory segment while retiring '" + normalizedRelPath + "': " + cursor);
                    }
                }
                else
                {
                    if ((attrs & FileAttributes.Directory) != 0)
                    {
                        if (segments.Length != 1)
                        {
                            throw new InvalidOperationException(
                                "Refusing to remove unexpected directory at multi-segment file path: " + cursor);
                        }
                        AssertNoReparsePointsRecursive(cursor, false);
                        DeleteDirectorySafeRecursive(cursor);
                    }
                    else
                    {
                        DeleteRegularNonReparseFileIfExists(cursor);
                    }
                }
            }
            PruneEmptyNonReparseAncestorDirectories(rootDir, normalizedRelPath);
        }

        private static void DeleteScopedRelativeFileAndPruneAncestors(string rootDir, string normalizedRelPath)
        {
            string[] segments = normalizedRelPath.Split('/');
            string cursor = rootDir;
            for (int i = 0; i < segments.Length; i++)
            {
                cursor = Path.Combine(cursor, segments[i]);
                FileAttributes attrs;
                if (!TryGetEntryAttributes(cursor, out attrs))
                {
                    PruneEmptyNonReparseAncestorDirectories(rootDir, normalizedRelPath);
                    return;
                }
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new InvalidOperationException(
                        "Refusing to remove symlink or junction entry: " + cursor);
                }
                if (i < segments.Length - 1)
                {
                    if ((attrs & FileAttributes.Directory) == 0)
                    {
                        throw new InvalidOperationException(
                            "Expected directory segment while removing '" + normalizedRelPath + "': " + cursor);
                    }
                }
                else
                {
                    DeleteRegularNonReparseFileIfExists(cursor);
                }
            }
            PruneEmptyNonReparseAncestorDirectories(rootDir, normalizedRelPath);
        }

        private static void ClearReadOnlyDirectoryAttributeIfNeeded(string dirPath)
        {
            FileAttributes attrs;
            if (TryGetEntryAttributes(dirPath, out attrs) &&
                (attrs & FileAttributes.Directory) != 0 &&
                (attrs & FileAttributes.ReparsePoint) == 0 &&
                (attrs & FileAttributes.ReadOnly) != 0)
            {
                File.SetAttributes(dirPath, attrs & ~FileAttributes.ReadOnly);
            }
        }

        private static void RetireCommittedUpgradeArtifacts(
            string installDir,
            string stagePath,
            string backupPath,
            string journalPath,
            List<string> stageEntries,
            List<string> backupEntries)
        {
            Exception firstError = null;
            try
            {
                if (EntryExists(stagePath))
                {
                    RetireKnownStageDirectory(stagePath, stageEntries);
                }
            }
            catch (Exception ex)
            {
                firstError = ex;
            }

            try
            {
                if (EntryExists(backupPath))
                {
                    RetireExplicitBackupDirectory(backupPath, backupEntries);
                }
            }
            catch (Exception ex)
            {
                if (firstError == null)
                {
                    firstError = ex;
                }
            }

            try
            {
                SweepJournalTempFiles(installDir, true);
            }
            catch (Exception ex)
            {
                if (firstError == null)
                {
                    firstError = ex;
                }
            }

            if (firstError != null)
            {
                throw new IOException(
                    "Unable to retire committed upgrade artifacts; keeping committed journal for retry: "
                    + firstError.Message,
                    firstError);
            }

            if (Directory.Exists(stagePath) || File.Exists(stagePath) ||
                Directory.Exists(backupPath) || File.Exists(backupPath) ||
                EntryExists(stagePath) || EntryExists(backupPath) ||
                HasRemainingJournalTempFiles(installDir))
            {
                throw new IOException(
                    "Committed upgrade artifacts still exist after retirement; keeping committed journal for retry.");
            }

            if (EntryExists(journalPath))
            {
                DeleteRegularNonReparseFileIfExists(journalPath);
            }
            if (EntryExists(journalPath))
            {
                throw new IOException("Unable to delete retired upgrade journal: " + journalPath);
            }
        }

        private static void RecoverInterruptedInstallIfNeeded(string installDir)
        {
            AssertNoPendingUninstallEntries(installDir);

            string journalPath = Path.Combine(installDir, JournalFileName);
            FileAttributes journalAttrs;
            if (!TryGetEntryAttributes(journalPath, out journalAttrs))
            {
                if (IsTransientOnlyFreshInstallState(installDir))
                {
                    SweepStaleUpgradeDirectories(installDir, true);
                }
                return;
            }

            UpgradeJournal journal;
            string reason;
            if (!TryValidateUpgradeJournal(installDir, out journal, out reason))
            {
                throw new InvalidOperationException(
                    "Refusing to modify directory with invalid JOY upgrade journal ("
                    + reason + "): " + journalPath);
            }

            string stagePath = Path.Combine(installDir, journal.StageDir);
            string backupPath = Path.Combine(installDir, journal.BackupDir);

            if (string.Equals(journal.Phase, "committed", StringComparison.Ordinal))
            {
                RetireCommittedUpgradeArtifacts(
                    installDir,
                    stagePath,
                    backupPath,
                    journalPath,
                    journal.StageEntries,
                    journal.PreExistingNames);
                return;
            }

            if (string.Equals(journal.Mode, "fresh", StringComparison.Ordinal))
            {
                bool isFreshSwapping = string.Equals(journal.Phase, "swapping", StringComparison.Ordinal);
                if (isFreshSwapping)
                {
                    for (int idx = journal.StageEntries.Count - 1; idx >= 0; idx--)
                    {
                        string sName = journal.StageEntries[idx];
                        bool inStage;
                        bool inStageDir;
                        bool inInstall;
                        bool inInstallDir;
                        if (!TryGetNonReparseRelativeEntryPresence(stagePath, sName, out inStage, out inStageDir) ||
                            !TryGetNonReparseRelativeEntryPresence(installDir, sName, out inInstall, out inInstallDir))
                        {
                            throw new InvalidOperationException(
                                "Refusing fresh install recovery with symlink or reparse entry for '" + sName + "'.");
                        }
                        if (!inStage && inInstall)
                        {
                            Directory.CreateDirectory(stagePath);
                            MoveJournaledEntryBetweenRoots(installDir, stagePath, sName);
                        }
                        if (!EntryExists(RelativePathToOsPath(installDir, sName)))
                        {
                            ClearStageMoveIntent(stagePath, sName);
                            PruneEmptyNonReparseAncestorDirectories(installDir, sName);
                        }
                    }
                    for (int idx = 0; idx < journal.StageEntries.Count; idx++)
                    {
                        string sName = journal.StageEntries[idx];
                        if (EntryExists(RelativePathToOsPath(installDir, sName)))
                        {
                            throw new InvalidOperationException(
                                "Interrupted fresh install recovery could not remove staged entry '"
                                + sName + "' from: " + installDir);
                        }
                    }
                }

                DeleteRegularNonReparseFileIfExists(journalPath);
                if (EntryExists(journalPath))
                {
                    throw new IOException("Unable to delete recovered fresh install journal: " + journalPath);
                }
                if (Directory.Exists(stagePath))
                {
                    if (isFreshSwapping)
                    {
                        RetireKnownStageDirectory(stagePath, journal.StageEntries);
                    }
                    else
                    {
                        DeleteDirectorySafeRecursive(stagePath);
                    }
                }
                if (Directory.Exists(backupPath))
                {
                    Directory.Delete(backupPath, false);
                }
                SweepStaleUpgradeDirectories(installDir, true);
                return;
            }

            // Validated mode == "upgrade" && phase == "swapping"
            HashSet<string> preExistingSet = new HashSet<string>(
                journal.PreExistingNames,
                StringComparer.OrdinalIgnoreCase);

            for (int idx = journal.StageEntries.Count - 1; idx >= 0; idx--)
            {
                string sName = journal.StageEntries[idx];
                bool expectDir = IsLegacyDirectoryStageEntry(sName, journal.StageDigests);
                bool inStage;
                bool inStageDir;
                bool inInstall;
                bool inInstallDir;
                bool inBackup;
                bool inBackupDir;
                if (!TryGetNonReparseRelativeEntryPresence(stagePath, sName, out inStage, out inStageDir) ||
                    !TryGetNonReparseRelativeEntryPresence(installDir, sName, out inInstall, out inInstallDir) ||
                    !TryGetNonReparseRelativeEntryPresence(backupPath, sName, out inBackup, out inBackupDir))
                {
                    throw new InvalidOperationException(
                        "Refusing upgrade recovery with symlink or reparse entry for '" + sName + "'.");
                }

                bool liveMatchesStagedKind = inInstall && (expectDir ? inInstallDir : !inInstallDir);
                if (!inStage && (!preExistingSet.Contains(sName) || inBackup))
                {
                    if (liveMatchesStagedKind)
                    {
                        Directory.CreateDirectory(stagePath);
                        MoveJournaledEntryBetweenRoots(installDir, stagePath, sName);
                    }
                    if (!EntryExists(RelativePathToOsPath(installDir, sName)))
                    {
                        ClearStageMoveIntent(stagePath, sName);
                        PruneEmptyNonReparseAncestorDirectories(installDir, sName);
                    }
                }
            }

            for (int idx = 0; idx < journal.StageEntries.Count; idx++)
            {
                string sName = journal.StageEntries[idx];
                bool expectDir = IsLegacyDirectoryStageEntry(sName, journal.StageDigests);
                bool inStage;
                bool inStageDir;
                bool inInstall;
                bool inInstallDir;
                bool inBackup;
                bool inBackupDir;
                TryGetNonReparseRelativeEntryPresence(stagePath, sName, out inStage, out inStageDir);
                TryGetNonReparseRelativeEntryPresence(installDir, sName, out inInstall, out inInstallDir);
                TryGetNonReparseRelativeEntryPresence(backupPath, sName, out inBackup, out inBackupDir);
                bool liveMatchesStagedKind = inInstall && (expectDir ? inInstallDir : !inInstallDir);
                if (!inStage && (!preExistingSet.Contains(sName) || inBackup) && liveMatchesStagedKind)
                {
                    throw new InvalidOperationException(
                        "Interrupted upgrade recovery could not evacuate staged entry '"
                        + sName + "' from: " + installDir);
                }
            }

            for (int idx = journal.PreExistingNames.Count - 1; idx >= 0; idx--)
            {
                string preName = journal.PreExistingNames[idx];
                bool inBackup;
                bool inBackupDir;
                if (!TryGetNonReparseRelativeEntryPresence(backupPath, preName, out inBackup, out inBackupDir))
                {
                    throw new InvalidOperationException(
                        "Refusing upgrade recovery with symlink or reparse backup entry for '" + preName + "'.");
                }
                if (inBackup)
                {
                    MoveJournaledEntryBetweenRoots(backupPath, installDir, preName);
                }
                PruneEmptyNonReparseAncestorDirectories(backupPath, preName);
            }

            if (Directory.Exists(backupPath) && Directory.GetFileSystemEntries(backupPath).Length > 0)
            {
                throw new InvalidOperationException(
                    "Interrupted upgrade recovery left un-restored entries in: " + backupPath);
            }
            for (int idx = 0; idx < journal.PreExistingNames.Count; idx++)
            {
                string expectedName = journal.PreExistingNames[idx];
                bool inInstall;
                bool inInstallDir;
                if (!TryGetNonReparseRelativeEntryPresence(installDir, expectedName, out inInstall, out inInstallDir) ||
                    !inInstall)
                {
                    throw new InvalidOperationException(
                        "Interrupted upgrade recovery could not verify restored entry '"
                        + expectedName + "' in: " + installDir);
                }
            }
            if (!HasPositiveJoyInstallationEvidence(installDir))
            {
                throw new InvalidOperationException(
                    "Interrupted upgrade recovery could not verify positive JOY installation evidence in: "
                    + installDir);
            }

            DeleteRegularNonReparseFileIfExists(journalPath);
            if (EntryExists(journalPath))
            {
                throw new IOException("Unable to delete recovered upgrade journal: " + journalPath);
            }
            if (Directory.Exists(backupPath))
            {
                Directory.Delete(backupPath, false);
            }
            if (Directory.Exists(stagePath))
            {
                RetireKnownStageDirectory(stagePath, journal.StageEntries);
            }
            SweepJournalTempFiles(installDir);
        }

        private static void SweepJournalTempFiles(string resolvedInstall, bool throwOnError = false)
        {
            if (!Directory.Exists(resolvedInstall)) return;
            Exception firstTempError = null;
            string[] candidates;
            try
            {
                candidates = Directory.GetFileSystemEntries(resolvedInstall, JournalTempPrefix + "*");
            }
            catch (Exception ex)
            {
                if (throwOnError)
                {
                    throw ex;
                }
                return;
            }
            foreach (string tempJournal in candidates)
            {
                if (IsJournalTempFileName(Path.GetFileName(tempJournal)))
                {
                    try
                    {
                        FileAttributes attrs;
                        if (!TryGetEntryAttributes(tempJournal, out attrs))
                        {
                            continue;
                        }
                        if ((attrs & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
                        {
                            if (throwOnError)
                            {
                                throw new InvalidOperationException(
                                    "Refusing to remove unexpected directory or reparse point at journal temp path: "
                                    + tempJournal);
                            }
                            continue;
                        }
                        if ((attrs & FileAttributes.ReadOnly) != 0)
                        {
                            File.SetAttributes(tempJournal, attrs & ~FileAttributes.ReadOnly);
                        }
                        File.Delete(tempJournal);
                    }
                    catch (Exception ex)
                    {
                        if (throwOnError && firstTempError == null)
                        {
                            firstTempError = ex;
                        }
                    }
                }
            }
            if (throwOnError && firstTempError != null)
            {
                throw firstTempError;
            }
        }

        private static bool HasRemainingJournalTempFiles(string resolvedInstall)
        {
            if (!Directory.Exists(resolvedInstall)) return false;
            foreach (string tempJournal in Directory.GetFileSystemEntries(resolvedInstall, JournalTempPrefix + "*"))
            {
                if (IsJournalTempFileName(Path.GetFileName(tempJournal)) && EntryExists(tempJournal))
                {
                    return true;
                }
            }
            return false;
        }

        private static bool TryValidateInstallControlEntries(
            string installDir,
            string allowedActiveStageDirName,
            bool allowStaleTokenDirs,
            bool allowActiveJournalFile,
            out string failureReason)
        {
            failureReason = null;
            FileAttributes rootAttrs;
            if (!TryGetEntryAttributes(installDir, out rootAttrs) ||
                (rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0)
            {
                failureReason = "Installation directory is missing or is a symlink/junction: " + installDir;
                return false;
            }

            foreach (string childPath in Directory.GetFileSystemEntries(installDir))
            {
                string childName = Path.GetFileName(childPath);
                if (IsUninstallControlEntryName(childName))
                {
                    failureReason = FormatPendingUninstallRefusalMessage(childName, childPath);
                    return false;
                }
                if (!IsReservedUpgradeControlName(childName))
                {
                    continue;
                }

                bool exists;
                bool isDir;
                if (!TryGetNonReparseEntryPresence(childPath, out exists, out isDir))
                {
                    if (childName.StartsWith(".joy-upgrade-journal.json.tmp", StringComparison.OrdinalIgnoreCase))
                    {
                        failureReason =
                            "Refusing to remove unexpected directory or reparse point at journal temp path: "
                            + childPath;
                    }
                    else
                    {
                        failureReason =
                            "Refusing to modify installation directory with symlink or reparse upgrade control entry: "
                            + childPath;
                    }
                    return false;
                }
                if (!exists)
                {
                    continue;
                }

                if (string.Equals(childName, LockFileName, StringComparison.OrdinalIgnoreCase))
                {
                    if (isDir)
                    {
                        failureReason =
                            "Refusing to modify installation directory with directory lock entry: " + childPath;
                        return false;
                    }
                }
                else if (string.Equals(childName, JournalFileName, StringComparison.OrdinalIgnoreCase))
                {
                    if (!allowActiveJournalFile)
                    {
                        failureReason =
                            "Unexpected upgrade journal entry present during preflight: " + childPath;
                        return false;
                    }
                    if (isDir)
                    {
                        failureReason =
                            "Refusing to modify installation directory with directory journal entry: " + childPath;
                        return false;
                    }
                }
                else if (IsJournalTempFileName(childName))
                {
                    if (isDir)
                    {
                        failureReason =
                            "Refusing to remove unexpected directory or reparse point at journal temp path: "
                            + childPath;
                        return false;
                    }
                }
                else if (IsTokenPrefixedDirName(childName, StageDirPrefix))
                {
                    if (!isDir)
                    {
                        failureReason =
                            "Refusing to remove unexpected non-directory or reparse point at staging path: "
                            + childPath;
                        return false;
                    }
                    if (!allowStaleTokenDirs &&
                        (string.IsNullOrEmpty(allowedActiveStageDirName) ||
                         !string.Equals(childName, allowedActiveStageDirName, StringComparison.OrdinalIgnoreCase)))
                    {
                        failureReason =
                            "Unexpected stale upgrade staging directory remains in installation directory: "
                            + childPath;
                        return false;
                    }
                }
                else if (IsTokenPrefixedDirName(childName, QuarantineDirPrefix))
                {
                    if (!isDir)
                    {
                        failureReason =
                            "Refusing to remove unexpected non-directory or reparse point at quarantine path: "
                            + childPath;
                        return false;
                    }
                    if (!allowStaleTokenDirs)
                    {
                        failureReason =
                            "Unexpected stale upgrade quarantine directory remains in installation directory: "
                            + childPath;
                        return false;
                    }
                }
                else if (childName.StartsWith(BackupDirPrefix, StringComparison.OrdinalIgnoreCase) &&
                         childName.Length > BackupDirPrefix.Length)
                {
                    if (!isDir)
                    {
                        failureReason =
                            "Refusing to modify installation directory with unsafe backup entry: " + childPath;
                        return false;
                    }
                }
                else
                {
                    if (childName.StartsWith(".joy-upgrade-journal.json.tmp", StringComparison.OrdinalIgnoreCase) &&
                        isDir)
                    {
                        failureReason =
                            "Refusing to remove unexpected directory or reparse point at journal temp path: "
                            + childPath;
                    }
                    else
                    {
                        failureReason =
                            "Refusing to modify installation directory with unrecognized upgrade control entry '"
                            + childName + "': " + childPath;
                    }
                    return false;
                }
            }

            return true;
        }

        private static void AssertUpgradeControlEntriesWellFormed(
            string installDir,
            string allowedActiveStageDirName,
            bool allowStaleTokenDirs,
            bool allowActiveJournalFile)
        {
            string reason;
            if (!TryValidateInstallControlEntries(
                installDir,
                allowedActiveStageDirName,
                allowStaleTokenDirs,
                allowActiveJournalFile,
                out reason))
            {
                throw new InvalidOperationException(reason);
            }
        }

        private static void SweepStaleUpgradeDirectories(string resolvedInstall, bool requireCleanJournalTemps)
        {
            if (!Directory.Exists(resolvedInstall)) return;
            AssertUpgradeControlEntriesWellFormed(resolvedInstall, null, true, false);
            SweepJournalTempFiles(resolvedInstall, requireCleanJournalTemps);
            if (requireCleanJournalTemps && HasRemainingJournalTempFiles(resolvedInstall))
            {
                throw new IOException(
                    "Stale upgrade journal temporary file remains in installation directory: "
                    + resolvedInstall);
            }

            foreach (string staleStage in Directory.GetFileSystemEntries(resolvedInstall, StageDirPrefix + "*"))
            {
                if (!IsTokenPrefixedDirName(Path.GetFileName(staleStage), StageDirPrefix))
                {
                    continue;
                }
                FileAttributes stageAttrs;
                if (!TryGetEntryAttributes(staleStage, out stageAttrs))
                {
                    continue;
                }
                if ((stageAttrs & FileAttributes.ReparsePoint) != 0 ||
                    (stageAttrs & FileAttributes.Directory) == 0)
                {
                    throw new InvalidOperationException(
                        "Refusing to remove unexpected non-directory or reparse point at staging path: "
                        + staleStage);
                }
                DeleteDirectorySafeRecursive(staleStage);
                if (EntryExists(staleStage))
                {
                    throw new IOException("Unable to remove stale upgrade staging directory: " + staleStage);
                }
            }

            foreach (string staleQuarantine in Directory.GetFileSystemEntries(resolvedInstall, QuarantineDirPrefix + "*"))
            {
                if (!IsTokenPrefixedDirName(Path.GetFileName(staleQuarantine), QuarantineDirPrefix))
                {
                    continue;
                }
                FileAttributes quarantineAttrs;
                if (!TryGetEntryAttributes(staleQuarantine, out quarantineAttrs))
                {
                    continue;
                }
                if ((quarantineAttrs & FileAttributes.ReparsePoint) != 0 ||
                    (quarantineAttrs & FileAttributes.Directory) == 0)
                {
                    throw new InvalidOperationException(
                        "Refusing to remove unexpected non-directory or reparse point at quarantine path: "
                        + staleQuarantine);
                }
                DeleteDirectorySafeRecursive(staleQuarantine);
                if (EntryExists(staleQuarantine))
                {
                    throw new IOException("Unable to remove stale upgrade quarantine directory: " + staleQuarantine);
                }
            }

            foreach (string staleBackup in Directory.GetFileSystemEntries(resolvedInstall, BackupDirPrefix + "*"))
            {
                FileAttributes backupAttrs;
                if (!TryGetEntryAttributes(staleBackup, out backupAttrs))
                {
                    continue;
                }
                if ((backupAttrs & FileAttributes.ReparsePoint) != 0 ||
                    (backupAttrs & FileAttributes.Directory) == 0)
                {
                    throw new InvalidOperationException(
                        "Refusing to modify installation directory with unsafe backup entry: "
                        + staleBackup);
                }
                if (!IsTokenPrefixedDirName(Path.GetFileName(staleBackup), BackupDirPrefix))
                {
                    if (requireCleanJournalTemps)
                    {
                        throw new InvalidOperationException(
                            "Refusing fresh installation with backup directory present: "
                            + staleBackup);
                    }
                    continue;
                }
                if (Directory.GetFileSystemEntries(staleBackup).Length == 0)
                {
                    Directory.Delete(staleBackup, false);
                    if (EntryExists(staleBackup))
                    {
                        throw new IOException(
                            "Unable to remove empty stale upgrade backup directory: " + staleBackup);
                    }
                }
                else if (requireCleanJournalTemps)
                {
                    throw new InvalidOperationException(
                        "Refusing fresh installation with non-empty backup directory present: "
                        + staleBackup);
                }
            }

            AssertUpgradeControlEntriesWellFormed(resolvedInstall, null, false, false);

            foreach (string remainingPath in Directory.GetFileSystemEntries(resolvedInstall))
            {
                string remainingName = Path.GetFileName(remainingPath);
                if (IsTokenPrefixedDirName(remainingName, StageDirPrefix) ||
                    IsTokenPrefixedDirName(remainingName, QuarantineDirPrefix) ||
                    (requireCleanJournalTemps &&
                     (IsJournalTempFileName(remainingName) ||
                      remainingName.StartsWith(BackupDirPrefix, StringComparison.OrdinalIgnoreCase))))
                {
                    throw new IOException(
                        "Stale upgrade control artifact '" + remainingName
                        + "' remains in installation directory: " + resolvedInstall);
                }
            }
        }

        private static void AssertFreshDestinationCleanForJournal(
            string resolvedInstall,
            string activeStageDirName,
            string activeBackupDirName)
        {
            FileAttributes rootAttrs;
            if (!TryGetEntryAttributes(resolvedInstall, out rootAttrs) ||
                (rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException(
                    "Fresh installation destination is missing or is a symlink/junction: " + resolvedInstall);
            }

            foreach (string entryPath in Directory.GetFileSystemEntries(resolvedInstall))
            {
                string name = Path.GetFileName(entryPath);
                bool entryExists;
                bool entryIsDir;
                if (!TryGetNonReparseEntryPresence(entryPath, out entryExists, out entryIsDir))
                {
                    throw new InvalidOperationException(
                        "Refusing fresh install journal publication because destination contains a symlink or reparse entry: "
                        + entryPath);
                }
                if (!entryExists)
                {
                    continue;
                }

                if (string.Equals(name, LockFileName, StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(name, JournalFileName, StringComparison.OrdinalIgnoreCase))
                {
                    if (entryIsDir)
                    {
                        throw new InvalidOperationException(
                            "Refusing fresh install journal publication because control file path is a directory: "
                            + entryPath);
                    }
                }
                else if (string.Equals(name, activeStageDirName, StringComparison.OrdinalIgnoreCase))
                {
                    if (!entryIsDir)
                    {
                        throw new InvalidOperationException(
                            "Refusing fresh install journal publication because active staging path is not a directory: "
                            + entryPath);
                    }
                }
                else if (string.Equals(name, activeBackupDirName, StringComparison.OrdinalIgnoreCase))
                {
                    if (!entryIsDir || Directory.GetFileSystemEntries(entryPath).Length != 0)
                    {
                        throw new InvalidOperationException(
                            "Refusing fresh install journal publication because active fresh backup directory is non-empty or not a directory: "
                            + entryPath);
                    }
                }
                else
                {
                    throw new InvalidOperationException(
                        "Refusing fresh install journal publication with unexpected entry '"
                        + name + "' in destination: " + resolvedInstall);
                }
            }
        }

        private static void ValidatePayloadDirectory(
            string rootDir,
            string contextLabel,
            bool strictPayloadClosure)
        {
            FileAttributes rootAttrs;
            if (!TryGetEntryAttributes(rootDir, out rootAttrs) ||
                (rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException(
                    contextLabel + " is missing or is a symlink/junction: " + rootDir);
            }

            if (!strictPayloadClosure)
            {
                AssertNoPendingUninstallEntries(rootDir);
            }
            AssertNoReparsePointsRecursive(rootDir, !strictPayloadClosure);

            for (int i = 0; i < RequiredPayloadFiles.Length; i++)
            {
                string reqRel = RequiredPayloadFiles[i];
                if (!IsRegularNonReparseRelativeFile(rootDir, reqRel, true))
                {
                    throw new InvalidOperationException(
                        contextLabel + " is incomplete (missing, empty, or unsafe required file '"
                        + reqRel + "').");
                }
            }

            VerifyHostCapabilitiesManifest(rootDir, contextLabel, strictPayloadClosure);
        }

        private static bool IsInstallerRootScriptName(string singleSegmentName)
        {
            for (int i = 0; i < SetupOnlyRootScripts.Length; i++)
            {
                if (string.Equals(singleSegmentName, SetupOnlyRootScripts[i], StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        private sealed class HostCapabilityFileEntry
        {
            public string Path;
            public long Bytes;
            public string Sha256;
        }

        private static bool TryCollectManifestAllowedTopNames(
            string manifestPath,
            out HashSet<string> allowedTopNames,
            out string errorReason)
        {
            allowedTopNames = null;
            errorReason = null;
            List<HostCapabilityFileEntry> manifestFiles;
            try
            {
                string manifestText = File.ReadAllText(manifestPath, Encoding.UTF8);
                if (!UpgradeJournal.TryParseHostCapabilitiesFiles(manifestText, out manifestFiles) ||
                    manifestFiles == null ||
                    manifestFiles.Count == 0)
                {
                    errorReason = "host-capabilities.json is malformed or lists no files";
                    return false;
                }
            }
            catch (Exception ex)
            {
                errorReason = ex.Message;
                return false;
            }

            Dictionary<string, HostCapabilityFileEntry> byRelPath =
                new Dictionary<string, HostCapabilityFileEntry>(StringComparer.OrdinalIgnoreCase);
            HashSet<string> topSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            topSet.Add(HostCapabilitiesFileName);

            for (int i = 0; i < manifestFiles.Count; i++)
            {
                HostCapabilityFileEntry entry = manifestFiles[i];
                string relPath = entry.Path;
                if (string.IsNullOrEmpty(relPath) ||
                    string.Equals(relPath, HostCapabilitiesFileName, StringComparison.OrdinalIgnoreCase) ||
                    relPath.IndexOf('\\') >= 0 ||
                    relPath.IndexOf(':') >= 0 ||
                    relPath[0] == '/' ||
                    relPath[relPath.Length - 1] == '/' ||
                    entry.Bytes < 0 ||
                    !IsLowerHex64(entry.Sha256))
                {
                    errorReason = "invalid file specification for '" + (relPath ?? "<null>") + "'";
                    return false;
                }
                string[] segments = relPath.Split('/');
                if (segments.Length == 0)
                {
                    errorReason = "empty path in host-capabilities.json";
                    return false;
                }
                for (int s = 0; s < segments.Length; s++)
                {
                    if (!IsSafeSingleSegmentName(segments[s]))
                    {
                        errorReason = "unsafe segment '" + segments[s] + "' in host-capabilities.json";
                        return false;
                    }
                }
                if (IsReservedUpgradeControlName(segments[0]))
                {
                    errorReason = "reserved control segment '" + segments[0] + "' in host-capabilities.json";
                    return false;
                }
                if (byRelPath.ContainsKey(relPath))
                {
                    errorReason = "duplicate path '" + relPath + "' in host-capabilities.json";
                    return false;
                }
                byRelPath[relPath] = entry;
                topSet.Add(segments[0]);
            }

            for (int i = 0; i < RequiredPayloadFiles.Length; i++)
            {
                string reqRel = RequiredPayloadFiles[i];
                if (string.Equals(reqRel, HostCapabilitiesFileName, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                HostCapabilityFileEntry found;
                if (!byRelPath.TryGetValue(reqRel, out found) || found.Bytes <= 0)
                {
                    errorReason = "required runtime file '" + reqRel + "' is missing from host-capabilities.json";
                    return false;
                }
            }

            allowedTopNames = topSet;
            return true;
        }

        private static bool TryCollectManifestDeclaredRelativeFiles(
            string manifestPath,
            out HashSet<string> declaredRelativeFiles,
            out HashSet<string> allowedDirPrefixes,
            out string errorReason)
        {
            declaredRelativeFiles = null;
            allowedDirPrefixes = null;
            errorReason = null;

            FileAttributes attrs;
            if (string.IsNullOrEmpty(manifestPath) ||
                !TryGetEntryAttributes(manifestPath, out attrs) ||
                (attrs & FileAttributes.Directory) != 0 ||
                (attrs & FileAttributes.ReparsePoint) != 0)
            {
                errorReason = "host-capabilities.json is missing, a directory, or a reparse point";
                return false;
            }

            FileInfo fi = new FileInfo(manifestPath);
            if (!fi.Exists || fi.Length <= 0 || fi.Length > MaxInventoryJsonBytes)
            {
                errorReason = "host-capabilities.json is empty or exceeds size limit";
                return false;
            }

            List<HostCapabilityFileEntry> manifestFiles;
            try
            {
                string manifestText = File.ReadAllText(manifestPath, Encoding.UTF8);
                if (!UpgradeJournal.TryParseHostCapabilitiesFiles(manifestText, out manifestFiles) ||
                    manifestFiles == null ||
                    manifestFiles.Count == 0)
                {
                    errorReason = "host-capabilities.json is malformed or lists no files";
                    return false;
                }
            }
            catch (Exception ex)
            {
                errorReason = ex.Message;
                return false;
            }

            Dictionary<string, HostCapabilityFileEntry> byRelPath =
                new Dictionary<string, HostCapabilityFileEntry>(StringComparer.OrdinalIgnoreCase);
            HashSet<string> filesSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            HashSet<string> dirPrefixes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            filesSet.Add(HostCapabilitiesFileName);

            for (int i = 0; i < manifestFiles.Count; i++)
            {
                HostCapabilityFileEntry entry = manifestFiles[i];
                string relPath = entry.Path;
                string[] segments;
                if (string.IsNullOrEmpty(relPath) ||
                    string.Equals(relPath, HostCapabilitiesFileName, StringComparison.OrdinalIgnoreCase) ||
                    entry.Bytes < 0 ||
                    !IsLowerHex64(entry.Sha256) ||
                    !IsSafeNormalizedRelativeFilePath(relPath, out segments) ||
                    segments[0].StartsWith(".joy-", StringComparison.OrdinalIgnoreCase))
                {
                    errorReason = "invalid file specification for '" + (relPath ?? "<null>") + "'";
                    return false;
                }
                if (byRelPath.ContainsKey(relPath))
                {
                    errorReason = "duplicate path '" + relPath + "' in host-capabilities.json";
                    return false;
                }
                byRelPath[relPath] = entry;
                filesSet.Add(relPath);
                AddAncestorDirectoryPrefixes(relPath, dirPrefixes);
            }

            foreach (string relFile in filesSet)
            {
                if (dirPrefixes.Contains(relFile))
                {
                    errorReason = "file path '" + relFile + "' collides with directory prefix in host-capabilities.json";
                    return false;
                }
            }

            for (int i = 0; i < RequiredPayloadFiles.Length; i++)
            {
                string reqRel = RequiredPayloadFiles[i];
                if (string.Equals(reqRel, HostCapabilitiesFileName, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                HostCapabilityFileEntry found;
                if (!byRelPath.TryGetValue(reqRel, out found) || found.Bytes <= 0)
                {
                    errorReason = "required runtime file '" + reqRel + "' is missing from host-capabilities.json";
                    return false;
                }
            }

            declaredRelativeFiles = filesSet;
            allowedDirPrefixes = dirPrefixes;
            return true;
        }

        private static void VerifyHostCapabilitiesManifest(
            string rootDir,
            string contextLabel,
            bool strictPayloadClosure)
        {
            if (!IsRegularNonReparseRelativeFile(rootDir, HostCapabilitiesFileName, true))
            {
                throw new InvalidOperationException(
                    contextLabel + " is incomplete (host-capabilities.json is missing, empty, or unsafe).");
            }

            string manifestPath = Path.Combine(rootDir, HostCapabilitiesFileName);
            List<HostCapabilityFileEntry> manifestFiles;
            string manifestText = File.ReadAllText(manifestPath, Encoding.UTF8);
            if (!UpgradeJournal.TryParseHostCapabilitiesFiles(manifestText, out manifestFiles) ||
                manifestFiles == null ||
                manifestFiles.Count == 0)
            {
                throw new InvalidOperationException(
                    contextLabel + " is incomplete (host-capabilities.json is malformed or lists no files).");
            }

            Dictionary<string, HostCapabilityFileEntry> byRelPath =
                new Dictionary<string, HostCapabilityFileEntry>(StringComparer.OrdinalIgnoreCase);
            HashSet<string> allowedDirectoryPrefixes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            HashSet<string> verifiedDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            verifiedDirs.Add(rootDir);

            for (int i = 0; i < manifestFiles.Count; i++)
            {
                HostCapabilityFileEntry entry = manifestFiles[i];
                string relPath = entry.Path;
                long expectedBytes = entry.Bytes;
                string expectedSha256 = entry.Sha256;
                if (string.IsNullOrEmpty(relPath) ||
                    string.Equals(relPath, HostCapabilitiesFileName, StringComparison.OrdinalIgnoreCase) ||
                    relPath.IndexOf('\\') >= 0 ||
                    relPath.IndexOf(':') >= 0 ||
                    relPath[0] == '/' ||
                    relPath[relPath.Length - 1] == '/' ||
                    expectedBytes < 0 ||
                    !IsLowerHex64(expectedSha256))
                {
                    throw new InvalidOperationException(
                        contextLabel + " is incomplete (invalid file entry '" + (relPath ?? "<null>") + "' in host-capabilities.json).");
                }
                if (byRelPath.ContainsKey(relPath))
                {
                    throw new InvalidOperationException(
                        contextLabel + " is incomplete (duplicate path '" + relPath + "' in host-capabilities.json).");
                }

                string[] segments = relPath.Split('/');
                if (segments.Length == 0)
                {
                    throw new InvalidOperationException(
                        contextLabel + " is incomplete (empty path in host-capabilities.json).");
                }
                for (int s = 0; s < segments.Length; s++)
                {
                    if (!IsSafeSingleSegmentName(segments[s]))
                    {
                        throw new InvalidOperationException(
                            contextLabel + " is incomplete (invalid segment '" + segments[s] + "' in host-capabilities.json).");
                    }
                }
                if (IsReservedUpgradeControlName(segments[0]))
                {
                    throw new InvalidOperationException(
                        contextLabel + " is incomplete (reserved segment '" + segments[0] + "' in host-capabilities.json).");
                }
                byRelPath[relPath] = entry;
                if (segments.Length > 1)
                {
                    string dirPrefix = segments[0];
                    allowedDirectoryPrefixes.Add(dirPrefix);
                    for (int s = 1; s < segments.Length - 1; s++)
                    {
                        dirPrefix = dirPrefix + "/" + segments[s];
                        allowedDirectoryPrefixes.Add(dirPrefix);
                    }
                }

                // Setup-JoyMedia.ps1 installs omit the three setup scripts from installDir even when
                // host-capabilities.json lists them; on non-strict post-install validation allow absence,
                // while verifying bytes and SHA-256 whenever strictPayloadClosure is active or the file exists.
                if (!strictPayloadClosure &&
                    segments.Length == 1 &&
                    IsInstallerRootScriptName(segments[0]) &&
                    !EntryExists(Path.Combine(rootDir, segments[0])))
                {
                    continue;
                }

                string cursor = rootDir;
                for (int s = 0; s < segments.Length; s++)
                {
                    cursor = Path.Combine(cursor, segments[s]);
                    if (s < segments.Length - 1)
                    {
                        if (!verifiedDirs.Contains(cursor))
                        {
                            FileAttributes dirAttrs;
                            if (!TryGetEntryAttributes(cursor, out dirAttrs) ||
                                (dirAttrs & FileAttributes.Directory) == 0 ||
                                (dirAttrs & FileAttributes.ReparsePoint) != 0)
                            {
                                throw new InvalidOperationException(
                                    contextLabel + " is incomplete (missing or unsafe directory for '" + relPath + "').");
                            }
                            verifiedDirs.Add(cursor);
                        }
                    }
                    else
                    {
                        FileAttributes fileAttrs;
                        if (!TryGetEntryAttributes(cursor, out fileAttrs) ||
                            (fileAttrs & FileAttributes.Directory) != 0 ||
                            (fileAttrs & FileAttributes.ReparsePoint) != 0)
                        {
                            throw new InvalidOperationException(
                                contextLabel + " is incomplete (missing or unsafe runtime file '" + relPath + "').");
                        }
                        FileInfo fi = new FileInfo(cursor);
                        if (!fi.Exists || fi.Length != expectedBytes)
                        {
                            throw new InvalidOperationException(
                                contextLabel + " is incomplete (size mismatch for runtime file '" + relPath + "').");
                        }
                        string actualSha256 = ComputeFileSha256Hex(cursor);
                        if (!string.Equals(actualSha256, expectedSha256, StringComparison.Ordinal))
                        {
                            throw new InvalidOperationException(
                                contextLabel + " is incomplete (SHA-256 digest mismatch for runtime file '" + relPath + "').");
                        }
                    }
                }
            }

            for (int i = 0; i < RequiredPayloadFiles.Length; i++)
            {
                string reqRel = RequiredPayloadFiles[i];
                if (string.Equals(reqRel, HostCapabilitiesFileName, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                HostCapabilityFileEntry found;
                if (!byRelPath.TryGetValue(reqRel, out found) || found.Bytes <= 0)
                {
                    throw new InvalidOperationException(
                        contextLabel + " is incomplete (required runtime file '" + reqRel + "' is missing from host-capabilities.json).");
                }
            }

            string resolvedMainRelativePath;
            if (!IsValidJoyAppPackageManifest(rootDir, JoyAppPackageJsonRelativePath, out resolvedMainRelativePath))
            {
                throw new InvalidOperationException(
                    contextLabel + " is incomplete (resources/app/package.json has missing, invalid, or unresolved main entrypoint).");
            }
            HostCapabilityFileEntry declaredMainEntry;
            if (!string.Equals(resolvedMainRelativePath, JoyMainEntryRelativePath, StringComparison.Ordinal) ||
                !byRelPath.TryGetValue(resolvedMainRelativePath, out declaredMainEntry) ||
                declaredMainEntry.Bytes <= 0)
            {
                throw new InvalidOperationException(
                    contextLabel + " is incomplete (resources/app/package.json main entrypoint '"
                    + resolvedMainRelativePath + "' does not resolve to verified Electron entrypoint '"
                    + JoyMainEntryRelativePath + "').");
            }

            if (strictPayloadClosure)
            {
                VerifyStrictPayloadClosure(rootDir, contextLabel, byRelPath, allowedDirectoryPrefixes);
            }
        }

        private static void VerifyStrictPayloadClosure(
            string rootDir,
            string contextLabel,
            Dictionary<string, HostCapabilityFileEntry> byRelPath,
            HashSet<string> allowedDirectoryPrefixes)
        {
            foreach (string topEntry in Directory.GetFileSystemEntries(rootDir))
            {
                FileAttributes attrs;
                if (!TryGetEntryAttributes(topEntry, out attrs) ||
                    (attrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new InvalidOperationException(
                        contextLabel + " contains missing or reparse entry: " + topEntry);
                }
                string name = Path.GetFileName(topEntry);
                if (IsReservedUpgradeControlName(name))
                {
                    throw new InvalidOperationException(
                        contextLabel + " contains reserved upgrade control entry '" + name + "'.");
                }
                bool isDir = (attrs & FileAttributes.Directory) != 0;
                if (isDir)
                {
                    if (!allowedDirectoryPrefixes.Contains(name))
                    {
                        throw new InvalidOperationException(
                            contextLabel + " contains undeclared directory '" + name + "' outside host-capabilities.json.");
                    }
                    VerifyStrictNestedFilesDeclared(topEntry, name, contextLabel, byRelPath, allowedDirectoryPrefixes);
                }
                else
                {
                    if (string.Equals(name, HostCapabilitiesFileName, StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    if (!byRelPath.ContainsKey(name))
                    {
                        throw new InvalidOperationException(
                            contextLabel + " contains undeclared file '" + name + "' outside host-capabilities.json.");
                    }
                }
            }
        }

        private static void VerifyStrictNestedFilesDeclared(
            string currentDir,
            string relativePrefix,
            string contextLabel,
            Dictionary<string, HostCapabilityFileEntry> byRelPath,
            HashSet<string> allowedDirectoryPrefixes)
        {
            foreach (string child in Directory.GetFileSystemEntries(currentDir))
            {
                FileAttributes attrs;
                if (!TryGetEntryAttributes(child, out attrs) ||
                    (attrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new InvalidOperationException(
                        contextLabel + " contains missing or reparse entry: " + child);
                }
                string childName = Path.GetFileName(child);
                string childRel = relativePrefix + "/" + childName;
                if ((attrs & FileAttributes.Directory) != 0)
                {
                    if (!allowedDirectoryPrefixes.Contains(childRel))
                    {
                        throw new InvalidOperationException(
                            contextLabel + " contains undeclared directory '" + childRel + "' outside host-capabilities.json.");
                    }
                    VerifyStrictNestedFilesDeclared(child, childRel, contextLabel, byRelPath, allowedDirectoryPrefixes);
                }
                else if (!byRelPath.ContainsKey(childRel))
                {
                    throw new InvalidOperationException(
                        contextLabel + " contains undeclared file '" + childRel + "' outside host-capabilities.json.");
                }
            }
        }

        private static void AssertNoReparsePointsRecursive(string directoryPath, bool skipReservedControlEntries)
        {
            foreach (string entry in Directory.GetFileSystemEntries(directoryPath))
            {
                string name = Path.GetFileName(entry);
                if (skipReservedControlEntries && IsReservedUpgradeControlName(name))
                {
                    continue;
                }
                FileAttributes attrs = File.GetAttributes(entry);
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new InvalidOperationException(
                        "Refusing payload entry with symlink or junction attributes: " + entry);
                }
                if ((attrs & FileAttributes.Directory) != 0)
                {
                    AssertNoReparsePointsRecursive(entry, false);
                }
            }
        }

        private static string GetTopRelativeSegment(string normalizedRootWithSlash, string fullDestPath)
        {
            string rel = fullDestPath.Substring(normalizedRootWithSlash.Length);
            int sepIdx = rel.IndexOfAny(new char[] { '\\', '/' });
            return sepIdx >= 0 ? rel.Substring(0, sepIdx) : rel;
        }

        private static bool IsSafeSingleSegmentName(string name)
        {
            if (string.IsNullOrWhiteSpace(name)) return false;
            if (name == "." || name == "..") return false;
            for (int i = 0; i < name.Length; i++)
            {
                char c = name[i];
                if (c < 0x20 || c == '\\' || c == '/' || c == ':')
                {
                    return false;
                }
            }
            return true;
        }

        private static bool IsReservedUpgradeControlName(string entryName)
        {
            if (string.IsNullOrEmpty(entryName)) return false;
            return IsStageInternalWitnessName(entryName) ||
                   IsUninstallControlEntryName(entryName) ||
                   entryName.StartsWith(".joy-upgrade", StringComparison.OrdinalIgnoreCase);
        }

        private static void AtomicReplaceFile(string sourceTempPath, string destinationPath)
        {
            if (!MoveFileExW(sourceTempPath, destinationPath, MoveFileReplaceExisting | MoveFileWriteThrough))
            {
                throw new IOException(
                    "Unable to atomically publish file: " + destinationPath,
                    Marshal.GetHRForLastWin32Error());
            }
        }

        private static void PublishUpgradeJournalAtomically(string installDir, string journalJson)
        {
            string journalPath = Path.Combine(installDir, JournalFileName);
            FileAttributes existingAttrs;
            if (TryGetEntryAttributes(journalPath, out existingAttrs))
            {
                if ((existingAttrs & FileAttributes.Directory) != 0 ||
                    (existingAttrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new InvalidOperationException(
                        "Refusing to overwrite unsafe upgrade journal entry: " + journalPath);
                }
            }

            string tempPath = Path.Combine(
                installDir,
                JournalTempPrefix + Guid.NewGuid().ToString("N").ToLowerInvariant());
            byte[] bytes = new UTF8Encoding(false).GetBytes(journalJson);
            try
            {
                using (FileStream fs = new FileStream(
                    tempPath,
                    FileMode.CreateNew,
                    FileAccess.Write,
                    FileShare.None))
                {
                    fs.Write(bytes, 0, bytes.Length);
                    fs.Flush(true);
                }
                AtomicReplaceFile(tempPath, journalPath);
            }
            catch
            {
                try { if (File.Exists(tempPath)) File.Delete(tempPath); } catch { }
                throw;
            }
        }

        private static bool EntryExists(string targetPath)
        {
            FileAttributes attrs;
            return TryGetEntryAttributes(targetPath, out attrs);
        }

        private static void MoveEntry(string sourcePath, string destPath)
        {
            FileAttributes attrs;
            if (!TryGetEntryAttributes(sourcePath, out attrs))
            {
                return;
            }
            if ((attrs & FileAttributes.Directory) != 0)
            {
                Directory.Move(sourcePath, destPath);
            }
            else
            {
                File.Move(sourcePath, destPath);
            }
        }

        private static void DeleteRegularNonReparseFileIfExists(string filePath)
        {
            FileAttributes attrs;
            if (!TryGetEntryAttributes(filePath, out attrs))
            {
                return;
            }
            if ((attrs & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
            {
                throw new InvalidOperationException(
                    "Refusing to remove unexpected directory or reparse point at regular file path: "
                    + filePath);
            }
            if ((attrs & FileAttributes.ReadOnly) != 0)
            {
                File.SetAttributes(filePath, attrs & ~FileAttributes.ReadOnly);
            }
            File.Delete(filePath);
        }

        private static void DeleteEntryIfExists(string targetPath)
        {
            FileAttributes attrs;
            if (!TryGetEntryAttributes(targetPath, out attrs))
            {
                return;
            }
            if ((attrs & FileAttributes.Directory) != 0)
            {
                DeleteDirectorySafeRecursive(targetPath);
            }
            else
            {
                if ((attrs & FileAttributes.ReadOnly) != 0)
                {
                    File.SetAttributes(targetPath, attrs & ~FileAttributes.ReadOnly);
                }
                File.Delete(targetPath);
            }
        }

        private static void DeleteDirectorySafeRecursive(string dirPath)
        {
            FileAttributes attrs;
            if (!TryGetEntryAttributes(dirPath, out attrs))
            {
                return;
            }
            if ((attrs & FileAttributes.ReparsePoint) != 0)
            {
                Directory.Delete(dirPath, false);
                return;
            }
            foreach (string child in Directory.GetFileSystemEntries(dirPath))
            {
                DeleteEntryIfExists(child);
            }
            if ((attrs & FileAttributes.ReadOnly) != 0)
            {
                File.SetAttributes(dirPath, attrs & ~FileAttributes.ReadOnly);
            }
            Directory.Delete(dirPath, false);
        }

        private sealed class UpgradeJournal
        {
            public int SchemaVersion;
            public string Product;
            public string Mode;
            public string Phase;
            public string Token;
            public string StageDir;
            public string BackupDir;
            public List<string> StageEntries;
            public Dictionary<string, string> StageDigests;
            public List<string> ReplaceNames;
            public List<string> PreExistingNames;

            public static string Serialize(
                int schemaVersion,
                string product,
                string mode,
                string phase,
                string token,
                string stageDir,
                string backupDir,
                List<string> stageEntries,
                Dictionary<string, string> stageDigests,
                List<string> replaceNames,
                List<string> preExistingNames)
            {
                StringBuilder sb = new StringBuilder(1024);
                sb.Append("{\n");
                sb.Append("  \"schemaVersion\": ");
                sb.Append(schemaVersion.ToString(CultureInfo.InvariantCulture));
                sb.Append(",\n  \"product\": ");
                AppendJsonString(sb, product);
                sb.Append(",\n  \"mode\": ");
                AppendJsonString(sb, mode);
                sb.Append(",\n  \"phase\": ");
                AppendJsonString(sb, phase);
                sb.Append(",\n  \"token\": ");
                AppendJsonString(sb, token);
                sb.Append(",\n  \"stageDir\": ");
                AppendJsonString(sb, stageDir);
                sb.Append(",\n  \"backupDir\": ");
                AppendJsonString(sb, backupDir);
                sb.Append(",\n  \"stageEntries\": ");
                AppendJsonStringList(sb, stageEntries);
                sb.Append(",\n  \"stageDigests\": ");
                AppendJsonStringMap(sb, stageDigests);
                sb.Append(",\n  \"replaceNames\": ");
                AppendJsonStringList(sb, replaceNames);
                sb.Append(",\n  \"preExistingNames\": ");
                AppendJsonStringList(sb, preExistingNames);
                sb.Append("\n}\n");
                return sb.ToString();
            }

            public static string SerializeStringMapDocument(Dictionary<string, string> values)
            {
                StringBuilder sb = new StringBuilder(512);
                AppendJsonStringMap(sb, values);
                sb.Append("\n");
                return sb.ToString();
            }

            public static bool TryParseStringMapDocument(
                string jsonText,
                out Dictionary<string, string> result)
            {
                result = null;
                if (string.IsNullOrWhiteSpace(jsonText)) return false;
                try
                {
                    int pos = 0;
                    if (jsonText.Length > 0 && jsonText[0] == '\uFEFF') pos = 1;
                    Dictionary<string, string> parsed = ParseStringMap(jsonText, ref pos);
                    SkipWhitespace(jsonText, ref pos);
                    if (pos != jsonText.Length) return false;
                    result = parsed;
                    return true;
                }
                catch
                {
                    result = null;
                    return false;
                }
            }

            public static bool TryParse(string jsonText, out UpgradeJournal result)
            {
                result = null;
                if (string.IsNullOrWhiteSpace(jsonText)) return false;
                try
                {
                    int pos = 0;
                    if (jsonText.Length > 0 && jsonText[0] == '\uFEFF') pos = 1;
                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length || jsonText[pos] != '{') return false;
                    pos++;

                    UpgradeJournal parsed = new UpgradeJournal();
                    HashSet<string> seenKeys = new HashSet<string>(StringComparer.Ordinal);
                    SkipWhitespace(jsonText, ref pos);
                    if (pos < jsonText.Length && jsonText[pos] == '}')
                    {
                        return false;
                    }

                    while (true)
                    {
                        SkipWhitespace(jsonText, ref pos);
                        string key = ParseJsonString(jsonText, ref pos);
                        if (!seenKeys.Add(key)) return false;

                        SkipWhitespace(jsonText, ref pos);
                        if (pos >= jsonText.Length || jsonText[pos] != ':') return false;
                        pos++;
                        SkipWhitespace(jsonText, ref pos);

                        if (string.Equals(key, "schemaVersion", StringComparison.Ordinal))
                        {
                            long ver = ParseNonNegativeJsonInt64(jsonText, ref pos);
                            if (ver > int.MaxValue) return false;
                            parsed.SchemaVersion = (int)ver;
                        }
                        else if (string.Equals(key, "product", StringComparison.Ordinal))
                        {
                            parsed.Product = ParseJsonString(jsonText, ref pos);
                        }
                        else if (string.Equals(key, "mode", StringComparison.Ordinal))
                        {
                            parsed.Mode = ParseJsonString(jsonText, ref pos);
                        }
                        else if (string.Equals(key, "phase", StringComparison.Ordinal))
                        {
                            parsed.Phase = ParseJsonString(jsonText, ref pos);
                        }
                        else if (string.Equals(key, "token", StringComparison.Ordinal))
                        {
                            parsed.Token = ParseJsonString(jsonText, ref pos);
                        }
                        else if (string.Equals(key, "stageDir", StringComparison.Ordinal))
                        {
                            parsed.StageDir = ParseJsonString(jsonText, ref pos);
                        }
                        else if (string.Equals(key, "backupDir", StringComparison.Ordinal))
                        {
                            parsed.BackupDir = ParseJsonString(jsonText, ref pos);
                        }
                        else if (string.Equals(key, "stageEntries", StringComparison.Ordinal))
                        {
                            parsed.StageEntries = ParseStringArray(jsonText, ref pos);
                        }
                        else if (string.Equals(key, "stageDigests", StringComparison.Ordinal))
                        {
                            parsed.StageDigests = ParseStringMap(jsonText, ref pos);
                        }
                        else if (string.Equals(key, "replaceNames", StringComparison.Ordinal))
                        {
                            parsed.ReplaceNames = ParseStringArray(jsonText, ref pos);
                        }
                        else if (string.Equals(key, "preExistingNames", StringComparison.Ordinal))
                        {
                            parsed.PreExistingNames = ParseStringArray(jsonText, ref pos);
                        }
                        else
                        {
                            return false;
                        }

                        SkipWhitespace(jsonText, ref pos);
                        if (pos >= jsonText.Length) return false;
                        if (jsonText[pos] == '}')
                        {
                            pos++;
                            break;
                        }
                        if (jsonText[pos] != ',') return false;
                        pos++;
                    }

                    SkipWhitespace(jsonText, ref pos);
                    if (pos != jsonText.Length) return false;
                    if (seenKeys.Count != 11) return false;
                    result = parsed;
                    return true;
                }
                catch
                {
                    result = null;
                    return false;
                }
            }

            public static bool TryParsePackageIdentity(
                string jsonText,
                out string packageName,
                out string packageVersion,
                out string packageMain)
            {
                packageName = null;
                packageVersion = null;
                packageMain = null;
                if (string.IsNullOrWhiteSpace(jsonText)) return false;
                try
                {
                    int pos = 0;
                    if (jsonText.Length > 0 && jsonText[0] == '\uFEFF') pos = 1;
                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length || jsonText[pos] != '{') return false;
                    pos++;

                    HashSet<string> seenKeys = new HashSet<string>(StringComparer.Ordinal);
                    bool sawName = false;
                    bool sawVersion = false;
                    bool sawMain = false;
                    string parsedName = null;
                    string parsedVersion = null;
                    string parsedMain = null;

                    SkipWhitespace(jsonText, ref pos);
                    if (pos < jsonText.Length && jsonText[pos] == '}')
                    {
                        return false;
                    }

                    while (true)
                    {
                        SkipWhitespace(jsonText, ref pos);
                        string key = ParseJsonString(jsonText, ref pos);
                        if (!seenKeys.Add(key)) return false;
                        SkipWhitespace(jsonText, ref pos);
                        if (pos >= jsonText.Length || jsonText[pos] != ':') return false;
                        pos++;
                        SkipWhitespace(jsonText, ref pos);

                        if (string.Equals(key, "name", StringComparison.Ordinal))
                        {
                            sawName = true;
                            parsedName = ParseJsonString(jsonText, ref pos);
                        }
                        else if (string.Equals(key, "version", StringComparison.Ordinal))
                        {
                            sawVersion = true;
                            parsedVersion = ParseJsonString(jsonText, ref pos);
                        }
                        else if (string.Equals(key, "main", StringComparison.Ordinal))
                        {
                            sawMain = true;
                            parsedMain = ParseJsonString(jsonText, ref pos);
                        }
                        else
                        {
                            SkipJsonValue(jsonText, ref pos);
                        }

                        SkipWhitespace(jsonText, ref pos);
                        if (pos >= jsonText.Length) return false;
                        if (jsonText[pos] == '}')
                        {
                            pos++;
                            break;
                        }
                        if (jsonText[pos] != ',') return false;
                        pos++;
                    }

                    SkipWhitespace(jsonText, ref pos);
                    if (pos != jsonText.Length || !sawName || !sawVersion || !sawMain)
                    {
                        return false;
                    }
                    packageName = parsedName;
                    packageVersion = parsedVersion;
                    packageMain = parsedMain;
                    return true;
                }
                catch
                {
                    packageName = null;
                    packageVersion = null;
                    packageMain = null;
                    return false;
                }
            }

            public static bool TryParseHostCapabilitiesFiles(
                string jsonText,
                out List<HostCapabilityFileEntry> files)
            {
                files = null;
                if (string.IsNullOrWhiteSpace(jsonText)) return false;
                try
                {
                    int pos = 0;
                    if (jsonText.Length > 0 && jsonText[0] == '\uFEFF') pos = 1;
                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length || jsonText[pos] != '{') return false;
                    pos++;

                    List<HostCapabilityFileEntry> parsedFiles = null;
                    bool sawFiles = false;
                    SkipWhitespace(jsonText, ref pos);
                    if (pos < jsonText.Length && jsonText[pos] == '}')
                    {
                        return false;
                    }

                    while (true)
                    {
                        SkipWhitespace(jsonText, ref pos);
                        string key = ParseJsonString(jsonText, ref pos);
                        SkipWhitespace(jsonText, ref pos);
                        if (pos >= jsonText.Length || jsonText[pos] != ':') return false;
                        pos++;
                        SkipWhitespace(jsonText, ref pos);

                        if (string.Equals(key, "files", StringComparison.Ordinal))
                        {
                            if (sawFiles) return false;
                            sawFiles = true;
                            parsedFiles = ParseHostFileEntryArray(jsonText, ref pos);
                        }
                        else
                        {
                            SkipJsonValue(jsonText, ref pos);
                        }

                        SkipWhitespace(jsonText, ref pos);
                        if (pos >= jsonText.Length) return false;
                        if (jsonText[pos] == '}')
                        {
                            pos++;
                            break;
                        }
                        if (jsonText[pos] != ',') return false;
                        pos++;
                    }

                    SkipWhitespace(jsonText, ref pos);
                    if (pos != jsonText.Length || !sawFiles || parsedFiles == null)
                    {
                        return false;
                    }
                    files = parsedFiles;
                    return true;
                }
                catch
                {
                    files = null;
                    return false;
                }
            }

            public static bool TryParseInventoryFilePaths(
                string jsonText,
                out List<string> filePaths)
            {
                filePaths = null;
                if (string.IsNullOrWhiteSpace(jsonText)) return false;
                try
                {
                    int pos = 0;
                    if (jsonText.Length > 0 && jsonText[0] == '\uFEFF') pos = 1;
                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length || jsonText[pos] != '{') return false;
                    pos++;

                    HashSet<string> seenTopKeys = new HashSet<string>(StringComparer.Ordinal);
                    List<string> parsedPaths = null;
                    bool sawFiles = false;

                    SkipWhitespace(jsonText, ref pos);
                    if (pos < jsonText.Length && jsonText[pos] == '}')
                    {
                        return false;
                    }

                    while (true)
                    {
                        SkipWhitespace(jsonText, ref pos);
                        string key = ParseJsonString(jsonText, ref pos);
                        if (!seenTopKeys.Add(key)) return false;
                        SkipWhitespace(jsonText, ref pos);
                        if (pos >= jsonText.Length || jsonText[pos] != ':') return false;
                        pos++;
                        SkipWhitespace(jsonText, ref pos);

                        if (string.Equals(key, "files", StringComparison.Ordinal))
                        {
                            sawFiles = true;
                            parsedPaths = ParseInventoryFilePathArray(jsonText, ref pos);
                        }
                        else
                        {
                            SkipJsonValue(jsonText, ref pos);
                        }

                        SkipWhitespace(jsonText, ref pos);
                        if (pos >= jsonText.Length) return false;
                        if (jsonText[pos] == '}')
                        {
                            pos++;
                            break;
                        }
                        if (jsonText[pos] != ',') return false;
                        pos++;
                    }

                    SkipWhitespace(jsonText, ref pos);
                    if (pos != jsonText.Length || !sawFiles || parsedPaths == null || parsedPaths.Count == 0)
                    {
                        return false;
                    }
                    filePaths = parsedPaths;
                    return true;
                }
                catch
                {
                    filePaths = null;
                    return false;
                }
            }

            private static List<string> ParseInventoryFilePathArray(string text, ref int pos)
            {
                if (pos >= text.Length || text[pos] != '[')
                {
                    throw new FormatException("Expected JSON array for files.");
                }
                pos++;
                List<string> paths = new List<string>();
                SkipWhitespace(text, ref pos);
                if (pos < text.Length && text[pos] == ']')
                {
                    pos++;
                    return paths;
                }
                while (true)
                {
                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length || text[pos] != '{')
                    {
                        throw new FormatException("Expected JSON object in files array.");
                    }
                    pos++;

                    HashSet<string> seenProps = new HashSet<string>(StringComparer.Ordinal);
                    string entryPath = null;
                    bool sawPath = false;

                    SkipWhitespace(text, ref pos);
                    if (pos < text.Length && text[pos] == '}')
                    {
                        throw new FormatException("Empty object in files array.");
                    }
                    while (true)
                    {
                        SkipWhitespace(text, ref pos);
                        string prop = ParseJsonString(text, ref pos);
                        if (!seenProps.Add(prop))
                        {
                            throw new FormatException("Duplicate property in file object.");
                        }
                        SkipWhitespace(text, ref pos);
                        if (pos >= text.Length || text[pos] != ':')
                        {
                            throw new FormatException("Expected ':' in file object.");
                        }
                        pos++;
                        SkipWhitespace(text, ref pos);

                        if (string.Equals(prop, "path", StringComparison.Ordinal))
                        {
                            sawPath = true;
                            entryPath = ParseJsonString(text, ref pos);
                        }
                        else
                        {
                            SkipJsonValue(text, ref pos);
                        }

                        SkipWhitespace(text, ref pos);
                        if (pos >= text.Length) throw new FormatException("Unterminated file object.");
                        if (text[pos] == '}')
                        {
                            pos++;
                            break;
                        }
                        if (text[pos] != ',') throw new FormatException("Expected ',' in file object.");
                        pos++;
                    }

                    if (!sawPath || string.IsNullOrEmpty(entryPath))
                    {
                        throw new FormatException("Missing path string in files array entry.");
                    }
                    paths.Add(entryPath);

                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length) throw new FormatException("Unterminated files array.");
                    if (text[pos] == ']')
                    {
                        pos++;
                        return paths;
                    }
                    if (text[pos] != ',') throw new FormatException("Expected ',' in files array.");
                    pos++;
                }
            }

            private static List<HostCapabilityFileEntry> ParseHostFileEntryArray(string text, ref int pos)
            {
                if (pos >= text.Length || text[pos] != '[')
                {
                    throw new FormatException("Expected JSON array for files.");
                }
                pos++;
                List<HostCapabilityFileEntry> entries = new List<HostCapabilityFileEntry>();
                SkipWhitespace(text, ref pos);
                if (pos < text.Length && text[pos] == ']')
                {
                    pos++;
                    return entries;
                }
                while (true)
                {
                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length || text[pos] != '{')
                    {
                        throw new FormatException("Expected JSON object in files array.");
                    }
                    pos++;

                    string entryPath = null;
                    long entryBytes = -1;
                    string entrySha256 = null;
                    bool sawPath = false;
                    bool sawBytes = false;
                    bool sawSha256 = false;

                    SkipWhitespace(text, ref pos);
                    if (pos < text.Length && text[pos] == '}')
                    {
                        throw new FormatException("Empty object in files array.");
                    }
                    while (true)
                    {
                        SkipWhitespace(text, ref pos);
                        string prop = ParseJsonString(text, ref pos);
                        SkipWhitespace(text, ref pos);
                        if (pos >= text.Length || text[pos] != ':')
                        {
                            throw new FormatException("Expected ':' in file object.");
                        }
                        pos++;
                        SkipWhitespace(text, ref pos);

                        if (string.Equals(prop, "path", StringComparison.Ordinal))
                        {
                            if (sawPath) throw new FormatException("Duplicate path.");
                            sawPath = true;
                            entryPath = ParseJsonString(text, ref pos);
                        }
                        else if (string.Equals(prop, "bytes", StringComparison.Ordinal))
                        {
                            if (sawBytes) throw new FormatException("Duplicate bytes.");
                            sawBytes = true;
                            entryBytes = ParseNonNegativeJsonInt64(text, ref pos);
                        }
                        else if (string.Equals(prop, "sha256", StringComparison.Ordinal))
                        {
                            if (sawSha256) throw new FormatException("Duplicate sha256.");
                            sawSha256 = true;
                            entrySha256 = ParseJsonString(text, ref pos);
                        }
                        else
                        {
                            SkipJsonValue(text, ref pos);
                        }

                        SkipWhitespace(text, ref pos);
                        if (pos >= text.Length) throw new FormatException("Unterminated file object.");
                        if (text[pos] == '}')
                        {
                            pos++;
                            break;
                        }
                        if (text[pos] != ',') throw new FormatException("Expected ',' in file object.");
                        pos++;
                    }

                    if (!sawPath || !sawBytes || !sawSha256 ||
                        string.IsNullOrEmpty(entryPath) || entryBytes < 0 || string.IsNullOrEmpty(entrySha256))
                    {
                        throw new FormatException("Incomplete file object in host-capabilities.json.");
                    }
                    HostCapabilityFileEntry item = new HostCapabilityFileEntry();
                    item.Path = entryPath;
                    item.Bytes = entryBytes;
                    item.Sha256 = entrySha256;
                    entries.Add(item);

                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length) throw new FormatException("Unterminated files array.");
                    if (text[pos] == ']')
                    {
                        pos++;
                        return entries;
                    }
                    if (text[pos] != ',') throw new FormatException("Expected ',' in files array.");
                    pos++;
                }
            }

            private static long ParseNonNegativeJsonInt64(string text, ref int pos)
            {
                if (pos >= text.Length) throw new FormatException("Expected JSON integer.");
                int start = pos;
                if (text[pos] == '0')
                {
                    pos++;
                    if (pos < text.Length && text[pos] >= '0' && text[pos] <= '9')
                    {
                        throw new FormatException("Leading zero in JSON integer.");
                    }
                }
                else if (text[pos] >= '1' && text[pos] <= '9')
                {
                    while (pos < text.Length && text[pos] >= '0' && text[pos] <= '9')
                    {
                        pos++;
                    }
                }
                else
                {
                    throw new FormatException("Invalid JSON integer.");
                }

                if (pos < text.Length && (text[pos] == '.' || text[pos] == 'e' || text[pos] == 'E'))
                {
                    throw new FormatException("Expected integer, found fractional/exponent number.");
                }
                long parsed;
                if (!long.TryParse(
                    text.Substring(start, pos - start),
                    NumberStyles.None,
                    CultureInfo.InvariantCulture,
                    out parsed))
                {
                    throw new FormatException("JSON integer overflow.");
                }
                return parsed;
            }

            private static void AppendJsonString(StringBuilder sb, string value)
            {
                if (value == null)
                {
                    sb.Append("null");
                    return;
                }
                sb.Append('"');
                for (int i = 0; i < value.Length; i++)
                {
                    char c = value[i];
                    switch (c)
                    {
                        case '"': sb.Append("\\\""); break;
                        case '\\': sb.Append("\\\\"); break;
                        case '\b': sb.Append("\\b"); break;
                        case '\f': sb.Append("\\f"); break;
                        case '\n': sb.Append("\\n"); break;
                        case '\r': sb.Append("\\r"); break;
                        case '\t': sb.Append("\\t"); break;
                        default:
                            if (c < 0x20)
                            {
                                sb.Append("\\u");
                                sb.Append(((int)c).ToString("x4"));
                            }
                            else
                            {
                                sb.Append(c);
                            }
                            break;
                    }
                }
                sb.Append('"');
            }

            private static void AppendJsonStringList(StringBuilder sb, List<string> values)
            {
                if (values == null)
                {
                    sb.Append("null");
                    return;
                }
                sb.Append('[');
                for (int i = 0; i < values.Count; i++)
                {
                    if (i > 0) sb.Append(", ");
                    AppendJsonString(sb, values[i]);
                }
                sb.Append(']');
            }

            private static void AppendJsonStringMap(StringBuilder sb, Dictionary<string, string> values)
            {
                if (values == null)
                {
                    sb.Append("null");
                    return;
                }
                List<string> keys = new List<string>(values.Keys);
                keys.Sort(StringComparer.Ordinal);
                sb.Append('{');
                for (int i = 0; i < keys.Count; i++)
                {
                    if (i > 0) sb.Append(", ");
                    string k = keys[i];
                    AppendJsonString(sb, k);
                    sb.Append(": ");
                    AppendJsonString(sb, values[k]);
                }
                sb.Append('}');
            }

            private static Dictionary<string, string> ParseStringMap(string text, ref int pos)
            {
                SkipWhitespace(text, ref pos);
                if (pos >= text.Length || text[pos] != '{')
                {
                    throw new FormatException("Expected JSON object for string map.");
                }
                pos++;
                Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.Ordinal);
                SkipWhitespace(text, ref pos);
                if (pos < text.Length && text[pos] == '}')
                {
                    pos++;
                    return map;
                }
                while (true)
                {
                    SkipWhitespace(text, ref pos);
                    string k = ParseJsonString(text, ref pos);
                    if (map.ContainsKey(k))
                    {
                        throw new FormatException("Duplicate key in JSON string map.");
                    }
                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length || text[pos] != ':')
                    {
                        throw new FormatException("Expected ':' in JSON string map.");
                    }
                    pos++;
                    SkipWhitespace(text, ref pos);
                    string v = ParseJsonString(text, ref pos);
                    map[k] = v;
                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length)
                    {
                        throw new FormatException("Unterminated JSON string map.");
                    }
                    if (text[pos] == '}')
                    {
                        pos++;
                        return map;
                    }
                    if (text[pos] != ',')
                    {
                        throw new FormatException("Expected ',' in JSON string map.");
                    }
                    pos++;
                }
            }

            private static void SkipWhitespace(string text, ref int pos)
            {
                while (pos < text.Length)
                {
                    char c = text[pos];
                    if (c == ' ' || c == '\t' || c == '\r' || c == '\n') pos++;
                    else break;
                }
            }

            private static string ParseJsonString(string text, ref int pos)
            {
                if (pos >= text.Length || text[pos] != '"')
                {
                    throw new FormatException("Expected JSON string.");
                }
                pos++;
                StringBuilder sb = new StringBuilder();
                while (pos < text.Length)
                {
                    char c = text[pos++];
                    if (c == '"')
                    {
                        return sb.ToString();
                    }
                    if (c < 0x20)
                    {
                        throw new FormatException("Unescaped control character in JSON string.");
                    }
                    if (c == '\\')
                    {
                        if (pos >= text.Length) throw new FormatException("Unterminated escape.");
                        char esc = text[pos++];
                        switch (esc)
                        {
                            case '"': sb.Append('"'); break;
                            case '\\': sb.Append('\\'); break;
                            case '/': sb.Append('/'); break;
                            case 'b': sb.Append('\b'); break;
                            case 'f': sb.Append('\f'); break;
                            case 'n': sb.Append('\n'); break;
                            case 'r': sb.Append('\r'); break;
                            case 't': sb.Append('\t'); break;
                            case 'u':
                                if (pos + 4 > text.Length) throw new FormatException("Invalid unicode escape.");
                                string hex = text.Substring(pos, 4);
                                sb.Append((char)Convert.ToInt32(hex, 16));
                                pos += 4;
                                break;
                            default:
                                throw new FormatException("Unsupported escape sequence.");
                        }
                    }
                    else
                    {
                        sb.Append(c);
                    }
                }
                throw new FormatException("Unterminated JSON string.");
            }

            private static List<string> ParseStringArray(string text, ref int pos)
            {
                if (pos >= text.Length || text[pos] != '[')
                {
                    throw new FormatException("Expected JSON array.");
                }
                pos++;
                List<string> list = new List<string>();
                SkipWhitespace(text, ref pos);
                if (pos < text.Length && text[pos] == ']')
                {
                    pos++;
                    return list;
                }
                while (true)
                {
                    SkipWhitespace(text, ref pos);
                    list.Add(ParseJsonString(text, ref pos));
                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length) throw new FormatException("Unterminated JSON array.");
                    if (text[pos] == ']')
                    {
                        pos++;
                        return list;
                    }
                    if (text[pos] != ',') throw new FormatException("Expected ',' in JSON array.");
                    pos++;
                }
            }

            private static void SkipJsonValue(string text, ref int pos)
            {
                SkipWhitespace(text, ref pos);
                if (pos >= text.Length) throw new FormatException("Unexpected end of JSON.");
                char c = text[pos];
                if (c == '"')
                {
                    ParseJsonString(text, ref pos);
                }
                else if (c == '{')
                {
                    pos++;
                    SkipWhitespace(text, ref pos);
                    if (pos < text.Length && text[pos] == '}') { pos++; return; }
                    while (true)
                    {
                        SkipWhitespace(text, ref pos);
                        ParseJsonString(text, ref pos);
                        SkipWhitespace(text, ref pos);
                        if (pos >= text.Length || text[pos] != ':') throw new FormatException("Expected ':'.");
                        pos++;
                        SkipJsonValue(text, ref pos);
                        SkipWhitespace(text, ref pos);
                        if (pos >= text.Length) throw new FormatException("Unterminated object.");
                        if (text[pos] == '}') { pos++; return; }
                        if (text[pos] != ',') throw new FormatException("Expected ','.");
                        pos++;
                    }
                }
                else if (c == '[')
                {
                    pos++;
                    SkipWhitespace(text, ref pos);
                    if (pos < text.Length && text[pos] == ']') { pos++; return; }
                    while (true)
                    {
                        SkipJsonValue(text, ref pos);
                        SkipWhitespace(text, ref pos);
                        if (pos >= text.Length) throw new FormatException("Unterminated array.");
                        if (text[pos] == ']') { pos++; return; }
                        if (text[pos] != ',') throw new FormatException("Expected ','.");
                        pos++;
                    }
                }
                else if (c == 't')
                {
                    ConsumeLiteral(text, ref pos, "true");
                }
                else if (c == 'f')
                {
                    ConsumeLiteral(text, ref pos, "false");
                }
                else if (c == 'n')
                {
                    ConsumeLiteral(text, ref pos, "null");
                }
                else if (c == '-' || (c >= '0' && c <= '9'))
                {
                    SkipJsonNumber(text, ref pos);
                }
                else
                {
                    throw new FormatException("Invalid JSON token.");
                }
            }

            private static void ConsumeLiteral(string text, ref int pos, string literal)
            {
                if (pos + literal.Length > text.Length ||
                    !string.Equals(text.Substring(pos, literal.Length), literal, StringComparison.Ordinal))
                {
                    throw new FormatException("Invalid JSON literal.");
                }
                pos += literal.Length;
            }

            private static void SkipJsonNumber(string text, ref int pos)
            {
                if (text[pos] == '-')
                {
                    pos++;
                    if (pos >= text.Length) throw new FormatException("Invalid negative number.");
                }
                if (text[pos] == '0')
                {
                    pos++;
                    if (pos < text.Length && text[pos] >= '0' && text[pos] <= '9')
                    {
                        throw new FormatException("Leading zero in JSON number.");
                    }
                }
                else if (text[pos] >= '1' && text[pos] <= '9')
                {
                    while (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') pos++;
                }
                else
                {
                    throw new FormatException("Invalid JSON number.");
                }

                if (pos < text.Length && text[pos] == '.')
                {
                    pos++;
                    if (pos >= text.Length || text[pos] < '0' || text[pos] > '9')
                    {
                        throw new FormatException("Invalid JSON fraction.");
                    }
                    while (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') pos++;
                }

                if (pos < text.Length && (text[pos] == 'e' || text[pos] == 'E'))
                {
                    pos++;
                    if (pos < text.Length && (text[pos] == '+' || text[pos] == '-')) pos++;
                    if (pos >= text.Length || text[pos] < '0' || text[pos] > '9')
                    {
                        throw new FormatException("Invalid JSON exponent.");
                    }
                    while (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') pos++;
                }
            }
        }

        private static void CreateShortcuts(string installPath)
        {
            try
            {
                string exePath = Path.Combine(installPath, "joy-media.exe");
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) return;
                dynamic shell = Activator.CreateInstance(shellType);

                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                string desktopLnk = Path.Combine(desktop, "JOY Media.lnk");
                dynamic shortcut1 = shell.CreateShortcut(desktopLnk);
                shortcut1.TargetPath = exePath;
                shortcut1.WorkingDirectory = installPath;
                shortcut1.Description = "JOY Media Desktop Application";
                shortcut1.Save();

                string startMenu = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Microsoft", "Windows", "Start Menu", "Programs");
                string startMenuLnk = Path.Combine(startMenu, "JOY Media.lnk");
                dynamic shortcut2 = shell.CreateShortcut(startMenuLnk);
                shortcut2.TargetPath = exePath;
                shortcut2.WorkingDirectory = installPath;
                shortcut2.Description = "JOY Media Desktop Application";
                shortcut2.Save();
            }
            catch { }
        }

        private static void RegisterUserPath(string installPath)
        {
            try
            {
                using (RegistryKey envKey = Registry.CurrentUser.OpenSubKey("Environment", true))
                {
                    if (envKey != null)
                    {
                        string path = envKey.GetValue("Path", "", RegistryValueOptions.DoNotExpandEnvironmentNames) as string ?? "";
                        string updated = UserPathEditor.WithCliDir(path, installPath);
                        if (updated != null)
                        {
                            envKey.SetValue("Path", updated, RegistryValueKind.ExpandString);
                        }
                    }
                }
            }
            catch { }
        }

        private static void RegisterUninstaller(string installPath)
        {
            string uninstallCmd = Path.Combine(installPath, UninstallerCmdFileName);
            if (!IsRegularNonReparseRelativeFile(installPath, UninstallerCmdFileName, true))
            {
                throw new InvalidOperationException(
                    "Installed uninstaller command is missing, empty, or unsafe: " + uninstallCmd);
            }
            try
            {
                string keyPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\JoyMedia";
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(keyPath))
                {
                    if (key != null)
                    {
                        string exePath = Path.Combine(installPath, JoyExeRelativePath);
                        key.SetValue("DisplayName", "JOY Media", RegistryValueKind.String);
                        key.SetValue("DisplayVersion", InstallerEngine.ProductVersion, RegistryValueKind.String);
                        key.SetValue("Publisher", "JOY Team", RegistryValueKind.String);
                        key.SetValue("DisplayIcon", exePath, RegistryValueKind.String);
                        key.SetValue("InstallLocation", installPath, RegistryValueKind.String);
                        key.SetValue("UninstallString", "\"" + uninstallCmd + "\"", RegistryValueKind.String);
                    }
                }
            }
            catch { }
        }
    }

    public class InstallerForm : Form
    {
        private ProgressBar progressBar;
        private Label statusLabel;
        private Label titleLabel;
        private Label subtitleLabel;
        private Button actionButton;
        private CheckBox launchCheckbox;

        public InstallerForm()
        {
            InitializeComponent();
            Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            this.Load += InstallerForm_Load;
        }

        private void InitializeComponent()
        {
            this.Text = "JOY Media Setup";
            this.Size = new Size(520, 290);
            this.FormBorderStyle = FormBorderStyle.FixedDialog;
            this.MaximizeBox = false;
            this.StartPosition = FormStartPosition.CenterScreen;
            this.BackColor = Color.FromArgb(18, 18, 20);
            this.ForeColor = Color.White;

            titleLabel = new Label
            {
                Text = "JOY Media v" + InstallerEngine.ProductVersion,
                Font = new Font("Segoe UI", 16, FontStyle.Bold),
                ForeColor = Color.FromArgb(0, 210, 255),
                Location = new Point(24, 20),
                AutoSize = true
            };

            subtitleLabel = new Label
            {
                Text = "100% Offline-First Professional Desktop NLE & Creative AI Studio",
                Font = new Font("Segoe UI", 9.5f),
                ForeColor = Color.FromArgb(180, 180, 190),
                Location = new Point(26, 56),
                AutoSize = true
            };

            statusLabel = new Label
            {
                Text = "Ready to install...",
                Font = new Font("Segoe UI", 9f),
                ForeColor = Color.FromArgb(220, 220, 230),
                Location = new Point(26, 105),
                Size = new Size(450, 22)
            };

            progressBar = new ProgressBar
            {
                Location = new Point(26, 132),
                Size = new Size(452, 22),
                Minimum = 0,
                Maximum = 100,
                Value = 0
            };

            launchCheckbox = new CheckBox
            {
                Text = "Launch JOY Media after setup completes",
                Font = new Font("Segoe UI", 9f),
                ForeColor = Color.FromArgb(200, 200, 210),
                Location = new Point(26, 172),
                AutoSize = true,
                Checked = true,
                Visible = false
            };

            actionButton = new Button
            {
                Text = "Install Now",
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                BackColor = Color.FromArgb(0, 150, 255),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Location = new Point(360, 205),
                Size = new Size(118, 34)
            };
            actionButton.FlatAppearance.BorderSize = 0;
            actionButton.Click += ActionButton_Click;

            this.Controls.Add(titleLabel);
            this.Controls.Add(subtitleLabel);
            this.Controls.Add(statusLabel);
            this.Controls.Add(progressBar);
            this.Controls.Add(launchCheckbox);
            this.Controls.Add(actionButton);
        }

        private async void InstallerForm_Load(object sender, EventArgs e)
        {
            await StartInstallAsync();
        }

        private async void ActionButton_Click(object sender, EventArgs e)
        {
            if (actionButton.Text == "Close" || actionButton.Text == "Finish")
            {
                if (launchCheckbox.Checked)
                {
                    try
                    {
                        string exePath = Path.Combine(InstallerEngine.GetInstallPath(), "joy-media.exe");
                        if (File.Exists(exePath))
                        {
                            System.Diagnostics.Process.Start(exePath);
                        }
                    }
                    catch { }
                }
                this.Close();
            }
            else
            {
                await StartInstallAsync();
            }
        }

        private async Task StartInstallAsync()
        {
            actionButton.Enabled = false;
            actionButton.Text = "Installing...";

            try
            {
                await Task.Run(() =>
                {
                    InstallerEngine.InstallSync((pct, text) =>
                    {
                        this.Invoke(new Action(() =>
                        {
                            progressBar.Value = Math.Min(100, Math.Max(0, pct));
                            statusLabel.Text = text;
                        }));
                    });
                });

                progressBar.Value = 100;
                statusLabel.Text = "JOY Media installed successfully!";
                statusLabel.ForeColor = Color.FromArgb(16, 185, 129);
                launchCheckbox.Visible = true;
                actionButton.Text = "Finish";
                actionButton.Enabled = true;
                actionButton.BackColor = Color.FromArgb(16, 185, 129);
            }
            catch (Exception ex)
            {
                statusLabel.Text = "Installation failed: " + ex.Message;
                statusLabel.ForeColor = Color.FromArgb(239, 68, 68);
                actionButton.Text = "Close";
                actionButton.Enabled = true;
            }
        }
    }
}
