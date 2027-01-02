// SPDX-License-Identifier: MIT
// The installed x64 application's elevated launcher and setup lifecycle helper.
// Temporary journaled Windows Time startup guard; no scheduled-task edits or forced process termination.
using System;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Security.Principal;
using System.ServiceProcess;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace Velvet.Setup {
    internal interface IClock {
        bool? InitialRunning();
        void Remember(bool running);
        void Forget();
        void CheckIdle();
        void CheckCanRestore();
        void RecoverGuard(bool resume = false);
        bool HasPeerBackup();
        void CheckPeerRestore();
        void RestorePeers();
        bool Running();
        void Stop();
        void Start();
    }

    internal static class Lease {
        // 10 means a fresh acquisition; 0 means an existing installation was upgraded.
        internal static int Install(IClock clock) {
            clock.CheckIdle();
            clock.RecoverGuard();
            clock.CheckCanRestore();
            bool fresh = !clock.InitialRunning().HasValue;
            if (fresh) clock.Remember(clock.Running());
            try {
                clock.Stop();
                return fresh ? 10 : 0;
            } catch {
                if (fresh) {
                    // Preserve the marker if rollback cannot be confirmed.
                    Rollback(clock);
                }
                throw;
            }
        }
        internal static void Rollback(IClock clock) {
            bool? initial = clock.InitialRunning();
            if (!initial.HasValue) return;
            clock.CheckIdle();
            if (initial.Value) {
                clock.CheckCanRestore();
                clock.Start();
            } else {
                // A failed setup must never start a service that was already stopped.
                clock.Running(); // Refuse to clear an uncertain/pending state.
            }
            clock.Forget();
        }
        internal static void Release(IClock clock) {
            clock.CheckIdle();
            clock.RecoverGuard();
            if (!clock.InitialRunning().HasValue) {
                if (clock.HasPeerBackup()) throw new InvalidOperationException("Windows Time peer backup exists without a valid installation lease; restore requires manual recovery.");
                return;
            }
            clock.CheckCanRestore();
            // The same protected backup is retained across upgrades. Check for
            // external changes before stopping Windows Time, then restore while
            // stopped. If any step fails uninstall must not remove the payload.
            if (clock.HasPeerBackup()) {
                clock.CheckPeerRestore();
                clock.Stop();
                clock.RestorePeers();
            }
            // The operator requested W32Time to resume on uninstall, even if they had
            // manually stopped an otherwise enabled service before first installation.
            clock.Start();
            clock.Forget();
        }
        internal static void PrepareLaunch(IClock clock) {
            clock.CheckIdle();
            if (!clock.InitialRunning().HasValue)
                throw new InvalidOperationException("No setup ownership marker. Repair the machine-wide installation first.");
            clock.RecoverGuard();
            clock.CheckCanRestore();
            // Windows triggers or reboot may have restarted W32Time since installation.
            clock.Stop();
        }
    }

    internal sealed class WindowsClock : IClock {
        private const string Key = @"SOFTWARE\Velvet Circuits\Open PTP\Windows Client";
        private const string Marker = "InitialW32TimeRunning";
        private const string PeerBackup = "NtpPeerBackupV1";
        private const string Service = "W32Time";
        private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(20);

        public bool? InitialRunning() {
            using (RegistryKey h = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
            using (RegistryKey k = h.OpenSubKey(Key, false)) {
                if (k == null) return null;
                object v = k.GetValue(Marker);
                if (v == null) return null;
                if (!(v is int) || ((int)v != 0 && (int)v != 1))
                    throw new InvalidOperationException("Invalid Windows Time ownership marker.");
                return (int)v == 1;
            }
        }
        public void Remember(bool running) {
            using (RegistryKey h = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
            using (RegistryKey k = h.CreateSubKey(Key)) {
                k.SetValue(Marker, running ? 1 : 0, RegistryValueKind.DWord);
                k.Flush();
            }
        }
        public void Forget() {
            using (RegistryKey h = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
            using (RegistryKey k = h.OpenSubKey(Key, true)) {
                if (k != null) { k.DeleteValue(Marker, false); k.Flush(); }
            }
        }
        public void CheckIdle() {
            // The mutex serializes our installed launcher and setup operations. Also
            // reject old previews/portable instances and unknown ptpd.exe ownership.
            using (ManagementObjectSearcher q = new ManagementObjectSearcher(
                "SELECT Name,CommandLine,ProcessId FROM Win32_Process WHERE Name='ptpd.exe' OR Name='node.exe' OR Name='powershell.exe'")) {
                using (ManagementObjectCollection result = q.Get()) {
                    foreach (ManagementObject proc in result) {
                        using (proc) {
                            string name = Convert.ToString(proc["Name"]);
                            string command = proc["CommandLine"] as string;
                            if (String.Equals(name, "powershell.exe", StringComparison.OrdinalIgnoreCase)) {
                                if (!String.IsNullOrEmpty(command) && (command.IndexOf("Run-Engine.ps1", StringComparison.OrdinalIgnoreCase) >= 0 || command.IndexOf("Manage-WindowsTime.ps1", StringComparison.OrdinalIgnoreCase) >= 0))
                                    throw new InvalidOperationException("A native supervisor or Windows Time operation is still active; wait for its exit.");
                                continue;
                            }
                            if (String.Equals(name, "ptpd.exe", StringComparison.OrdinalIgnoreCase) ||
                                String.IsNullOrEmpty(command) ||
                                command.IndexOf("server.mjs", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                command.IndexOf("Velvet Open PTP Windows Client", StringComparison.OrdinalIgnoreCase) >= 0)
                                throw new InvalidOperationException("A PTP engine or possible management server is still active (PID " +
                                    proc["ProcessId"] + "). Close it gracefully before continuing.");
                        }
                    }
                }
            }
        }
        private bool HasGuard() {
            using (RegistryKey h = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
            using (RegistryKey k = h.OpenSubKey(Key, false)) return k != null && k.GetValue("W32TimeGuardV1") != null;
        }
        public void RecoverGuard(bool resume = false) {
            if (!HasGuard()) return;
            CheckIdle();
            RunPeerRestore("GuardRelease");
            if (HasGuard()) throw new InvalidOperationException("Windows Time startup recovery not confirmed.");
            if (resume) Start();
        }
        public void CheckCanRestore() {
            if (HasGuard()) { RunPeerRestore("GuardCheck"); return; }
            using (RegistryKey k = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\W32Time")) {
                object mode = k == null ? null : k.GetValue("Start");
                if (!(mode is int) || (((int)mode != 2) && ((int)mode != 3)))
                    throw new InvalidOperationException("Windows Time is absent, disabled, or governed by an unsupported startup configuration. Setup will not change its startup type.");
            }
        }
        public bool HasPeerBackup() {
            using (RegistryKey h = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
            using (RegistryKey k = h.OpenSubKey(Key, false))
                return k != null && k.GetValue(PeerBackup) != null;
        }
        private void RunPeerRestore(string action) {
            // Setup may invoke this helper from its temporary directory, but only the
            // protected, already installed PowerShell payload can restore the journal.
            string directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Velvet Open PTP Windows Client");
            string script = Path.Combine(directory, @"web\Manage-WindowsTime.ps1");
            if (!File.Exists(script)) throw new InvalidOperationException("Window Time restoration helper missing; repair the installation before uninstall.");
            string powershell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0");
            ProcessStartInfo info = new ProcessStartInfo {
                FileName = Path.Combine(powershell, "powershell.exe"),
                Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + script + "\" -Action " + action,
                WorkingDirectory = directory, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardOutput = true, RedirectStandardError = true
            };
            info.EnvironmentVariables["PSModulePath"] = Path.Combine(powershell,"Modules") + ";" +
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"WindowsPowerShell\Modules");
            info.EnvironmentVariables["PATH"] = Environment.SystemDirectory + ";" + powershell + ";" +
                Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            using (Process p = Process.Start(info)) {
                if (!p.WaitForExit(25000)) throw new System.TimeoutException("Windows Time peer restoration could not be confirmed; retry only after the helper exits.");
                if (p.ExitCode != 0) throw new InvalidOperationException("Windows Time peer restoration refused: " + p.StandardError.ReadToEnd());
            }
        }
        public void CheckPeerRestore() { RunPeerRestore("RestoreCheck"); }
        public void RestorePeers() { 
            RunPeerRestore("Restore");
            if (HasPeerBackup()) throw new InvalidOperationException("Windows Time peer backup was not cleared after verified restoration.");
        }
        public bool Running() {
            using (ServiceController sc = new ServiceController(Service)) {
                sc.Refresh();
                Stopwatch elapsed = Stopwatch.StartNew();
                while (sc.Status == ServiceControllerStatus.StartPending ||
                       sc.Status == ServiceControllerStatus.StopPending ||
                       sc.Status == ServiceControllerStatus.ContinuePending ||
                       sc.Status == ServiceControllerStatus.PausePending) {
                    if (elapsed.Elapsed > Timeout) throw new System.TimeoutException("Windows Time state did not settle.");
                    Thread.Sleep(250);
                    sc.Refresh();
                }
                if (sc.Status == ServiceControllerStatus.Running) return true;
                if (sc.Status == ServiceControllerStatus.Stopped) return false;
                throw new InvalidOperationException("Unexpected Windows Time service state: " + sc.Status);
            }
        }
        public void Stop() {
            if (!Running()) return;
            // sc.exe requests a stop of W32Time only. Unlike recursive service-stop
            // helpers it does not stop dependent services or use a force option.
            using (Process p = Process.Start(new ProcessStartInfo {
                FileName = Path.Combine(Environment.SystemDirectory, "sc.exe"),
                Arguments = "stop W32Time", UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardOutput = true, RedirectStandardError = true
            })) {
                if (!p.WaitForExit(20000)) throw new System.TimeoutException("Windows Time stop request timed out.");
                if (p.ExitCode != 0 && Running())
                    throw new InvalidOperationException("Windows Time stop request failed: " + p.StandardOutput.ReadToEnd() + p.StandardError.ReadToEnd());
            }
            using (ServiceController sc = new ServiceController(Service))
                sc.WaitForStatus(ServiceControllerStatus.Stopped, Timeout);
            if (Running()) throw new InvalidOperationException("Windows Time is still running.");
        }
        public void Start() {
            if (Running()) return;
            using (ServiceController sc = new ServiceController(Service)) {
                sc.Start();
                sc.WaitForStatus(ServiceControllerStatus.Running, Timeout);
            }
            if (!Running()) throw new InvalidOperationException("Windows Time did not start.");
        }
    }

    internal static class Program {
        private const string SharedMutex = @"Global\VelvetOpenPTPWindowsClientSetupAndLaunch";
        private static string NodePath() {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"nodejs\node.exe");
        }
        private static ProcessStartInfo NodeInfo(string arguments, string directory) {
            string node = NodePath();
            if (!File.Exists(node))
                throw new InvalidOperationException("Install Node.js 20 or newer into Program Files from the official Node.js installer.");
            ProcessStartInfo p = new ProcessStartInfo(node, arguments);
            p.WorkingDirectory = directory;
            p.UseShellExecute = false;
            // Do not elevate arbitrary per-user Node modules, runtime overrides,
            // executables selected via PATH, or portable-test environment settings.
            foreach (string key in new string[] {
                "NODE_OPTIONS","NODE_PATH","NODE_EXTRA_CA_CERTS","NODE_V8_COVERAGE",
                "VELVET_PTP_ENGINE","VELVET_PTP_DATA","VELVET_PTP_PORT"
            }) p.EnvironmentVariables.Remove(key);
            string powershell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0");
            p.EnvironmentVariables["PATH"] = Environment.SystemDirectory + ";" + powershell + ";" +
                Environment.GetFolderPath(Environment.SpecialFolder.Windows) + ";" + Path.GetDirectoryName(node);
            p.EnvironmentVariables["LOCALAPPDATA"] = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            p.EnvironmentVariables["PSModulePath"] = Path.Combine(powershell,"Modules") + ";" +
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"WindowsPowerShell\Modules");
            return p;
        }
        private static void CheckNode() {
            ProcessStartInfo info = NodeInfo("-e \"process.exit(parseInt(process.versions.node,10)>=20?0:1)\"",
                Path.GetDirectoryName(NodePath()));
            info.CreateNoWindow = true;
            using (Process p = Process.Start(info)) {
                if (!p.WaitForExit(15000) || p.ExitCode != 0)
                    throw new InvalidOperationException("A supported Node.js 20+ runtime is required.");
            }
        }
        private static string PasswordJson(string password) {
            // JSON string literal without additional framework dependencies.
            System.Text.StringBuilder json = new System.Text.StringBuilder("\"");
            foreach (char c in password) json.Append("\\u" + ((int)c).ToString("x4"));
            return json.Append("\"").ToString();
        }
        private static void ConfigurePassword(string directory, bool reset) {
            string verifier = Path.Combine(directory, @"web\admin-password.json");
            if (!reset && File.Exists(verifier)) return;
            using (Form form = new Form()) {
                form.Text = reset ? "Reset administrator password" : "Set administrator password";
                form.StartPosition = FormStartPosition.CenterScreen;
                form.FormBorderStyle = FormBorderStyle.FixedDialog; form.MaximizeBox = false; form.MinimizeBox = false;
                form.ClientSize = new System.Drawing.Size(440, 190);
                Label l1 = new Label { Text = "Administrator password (at least 8 characters)", Left = 16, Top = 18, Width = 400 };
                TextBox p1 = new TextBox { Left = 16, Top = 42, Width = 408, UseSystemPasswordChar = true, MaxLength = 128 };
                Label l2 = new Label { Text = "Confirm password", Left = 16, Top = 76, Width = 400 };
                TextBox p2 = new TextBox { Left = 16, Top = 100, Width = 408, UseSystemPasswordChar = true, MaxLength = 128 };
                Button ok = new Button { Text = "Save password", Left = 194, Top = 146, Width = 120 };
                Button cancel = new Button { Text = "Cancel", Left = 324, Top = 146, Width = 100, DialogResult = DialogResult.Cancel };
                ok.Click += delegate {
                    if (p1.Text.Length < 8 || p1.Text != p2.Text) {
                        MessageBox.Show(form, "Use at least 8 characters and enter the same password twice."); return;
                    }
                    form.DialogResult = DialogResult.OK;
                };
                form.Controls.AddRange(new Control[]{l1,p1,l2,p2,ok,cancel});form.AcceptButton=ok;form.CancelButton=cancel;
                if (form.ShowDialog() != DialogResult.OK) throw new OperationCanceledException("Password setup cancelled.");
                ProcessStartInfo info = NodeInfo("\"" + Path.Combine(directory, @"web\admin-auth.mjs") + "\" --set-password", directory);
                info.RedirectStandardInput = true;info.CreateNoWindow = true;
                using (Process p = Process.Start(info)) {
                    p.StandardInput.Write(PasswordJson(p1.Text));p.StandardInput.Close();
                    p1.Clear();p2.Clear();
                    if (!p.WaitForExit(30000) || p.ExitCode != 0) throw new InvalidOperationException("Password setup failed.");
                }
            }
        }
        private static int Launch(IClock clock) {
            string directory = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
            string expected = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Velvet Open PTP Windows Client");
            if (!String.Equals(Path.GetFullPath(directory), Path.GetFullPath(expected), StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("The elevated launcher must run from its protected Program Files installation.");
            string server = Path.Combine(directory, @"web\server.mjs");
            if (!File.Exists(server)) throw new InvalidOperationException("Web UI payload is missing. Repair the installation.");
            CheckNode();
            clock.CheckIdle();
            ConfigurePassword(directory, false);
            Lease.PrepareLaunch(clock);
            Console.WriteLine("Velvet Open PTP Windows Client - administrator mode");
            Console.WriteLine("Windows Time stopped. Start PTP explicitly from the Web UI.");
            Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) { e.Cancel = true; };
            using (Process p = Process.Start(NodeInfo("\"" + server + "\"", directory))) {
                p.WaitForExit();
                int result = p.ExitCode;
                // The native supervisor handles EOF. Wait for confirmed absence
                // of both processes before restoring a surviving guard journal.
                for (int i=0; ; i++) {
                    try { clock.CheckIdle(); break; }
                    catch { if(i>=30) throw; Thread.Sleep(500); }
                }
                clock.RecoverGuard(true);
                return result;
            }
        }
        public static int Main(string[] args) {
            string mode = args.Length == 0 ? "--launch" : args[0];
            if (mode == "--self-test" && args.Length == 1) return Tests.Run();
            try {
                if (args.Length > 1) throw new ArgumentException("Unexpected arguments.");
                using (WindowsIdentity id = WindowsIdentity.GetCurrent())
                    if (!new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator))
                        throw new InvalidOperationException("Administrator approval is required.");
                using (Mutex mutex = new Mutex(false, SharedMutex)) {
                    bool owned = false;
                    try {
                        try { owned = mutex.WaitOne(0); } catch (AbandonedMutexException) { owned = true; }
                        if (!owned) throw new InvalidOperationException("The installed client or another setup operation is already running. Stop it gracefully first.");
                        WindowsClock clock = new WindowsClock();
                        switch (mode) {
                            case "--check": CheckNode(); clock.CheckIdle(); clock.CheckCanRestore(); clock.Running(); clock.InitialRunning(); return 0;
                            case "--install": CheckNode(); return Lease.Install(clock);
                            case "--rollback": Lease.Rollback(clock); return 0;
                            case "--uninstall": Lease.Release(clock); return 0;
                            case "--reset-password":
                                clock.CheckIdle(); CheckNode();
                                string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Velvet Open PTP Windows Client");
                                ConfigurePassword(dir, true); return 0;
                            case "--launch": return Launch(clock);
                            default: throw new ArgumentException("Unknown lifecycle operation.");
                        }
                    } finally { if (owned) mutex.ReleaseMutex(); }
                }
            } catch (Exception e) {
                string message = e.Message;
                Console.Error.WriteLine(message);
                MessageBox.Show(message, "Velvet Open PTP Windows Client", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }
    }

    // Runs exclusively against an in-memory clock; no Windows services, registry,
    // network or processes are touched when --self-test is selected.
    internal static class Tests {
        private sealed class Fake : IClock {
            internal bool running, busy, disabled, failStop, failStart, peerBackup, peerConflict, failPeerRestore;
            internal bool? marker;
            internal int stops, starts, restorations;
            public bool? InitialRunning() { return marker; }
            public void Remember(bool initial) { marker = initial; }
            public void Forget() { marker = null; }
            public void CheckIdle() { if (busy) throw new Exception("busy"); }
            public void RecoverGuard(bool resume = false) {}
            public void CheckCanRestore() { if (disabled) throw new Exception("disabled"); }
            public bool HasPeerBackup() { return peerBackup; }
            public void CheckPeerRestore() { if (peerConflict) throw new Exception("external peers"); }
            public void RestorePeers() { if (running || failPeerRestore) throw new Exception("restore blocked"); restorations++; peerBackup = false; }
            public bool Running() { return running; }
            public void Stop() { stops++; if (failStop) { running = false; throw new Exception("stop"); } running = false; }
            public void Start() { starts++; if (failStart) throw new Exception("start"); running = true; }
        }
        private static void Check(bool yes, string label) { if (!yes) throw new Exception("FAIL: " + label); }
        private static void Fails(Action work) {
            try { work(); } catch { return; }
            throw new Exception("Expected failure");
        }
        internal static int Run() {
            try {
                Fake c = new Fake { running = true };
                Check(Lease.Install(c) == 10 && c.marker == true && !c.running, "fresh install stops service");
                Check(Lease.Install(c) == 0 && c.marker == true, "upgrade preserves original state");
                c.running = true; Lease.PrepareLaunch(c);
                Check(!c.running, "launch stops service restarted by Windows");
                c.busy = true; Fails(delegate { Lease.Release(c); }); Check(c.marker == true && !c.running, "cannot uninstall while running");
                c.busy = false; Lease.Release(c); Check(c.running && c.marker == null, "uninstall starts service");
                c = new Fake { running = false }; Lease.Install(c); Lease.Release(c);
                Check(c.running && c.marker == null, "uninstall starts previously manually stopped service");
                c = new Fake { running = true, failStop = true }; Fails(delegate { Lease.Install(c); });
                Check(c.running && c.marker == null, "stop failure rolls back original running state");
                c = new Fake { running = false }; Lease.Install(c); Lease.Rollback(c);
                Check(!c.running && c.marker == null && c.starts == 0, "rollback preserves initial stopped state");
                c = new Fake { running = true, disabled = true }; Fails(delegate { Lease.Install(c); });
                Check(c.running && c.marker == null && c.stops == 0, "pre-disabled startup policy not overridden");
                c = new Fake { running = true }; Lease.Install(c); c.failStart = true;
                Fails(delegate { Lease.Release(c); }); Check(c.marker == true, "failed restore retains ownership");
                c = new Fake { running = true }; Fails(delegate { Lease.PrepareLaunch(c); });
                Check(c.running && c.stops == 0, "unmanaged launch refuses service change");
                c = new Fake { running = true, marker = true, peerBackup = true };
                Lease.Release(c); Check(c.restorations == 1 && c.running && !c.peerBackup && c.marker == null, "restore original peers before service restart");
                c = new Fake { running = true, marker = true, peerBackup = true, peerConflict = true };
                Fails(delegate { Lease.Release(c); }); Check(c.running && c.stops == 0 && c.peerBackup && c.marker == true, "external change blocks uninstall before stopping service");
                c = new Fake { running = false, marker = true, peerBackup = true, failPeerRestore = true };
                Fails(delegate { Lease.Release(c); }); Check(!c.running && c.starts == 0 && c.peerBackup && c.marker == true, "failed restore preserves backup and blocks restart");
                c = new Fake { running = false, peerBackup = true };
                Fails(delegate { Lease.Release(c); }); Check(c.peerBackup && c.starts == 0, "orphaned backup blocks uninstall");
                Console.WriteLine("Clock lifecycle mock tests: PASS (14 scenarios).");
                return 0;
            } catch (Exception e) { Console.Error.WriteLine(e.Message); return 1; }
        }
    }
}
