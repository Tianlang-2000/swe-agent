// Windows GUI executable source. A GUI subsystem avoids a hidden PowerShell host.
// IFileDialog in folder mode is the modern Explorer-style directory picker.
export const nativeDirectoryPickerSource = String.raw`
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class DirectoryPicker {
  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IFileDialog {
    [PreserveSig] int Show(IntPtr owner);
    void SetFileTypes(uint count, IntPtr filters);
    void SetFileTypeIndex(uint index);
    void GetFileTypeIndex(out uint index);
    void Advise(IntPtr events, out uint cookie);
    void Unadvise(uint cookie);
    void SetOptions(uint options);
    void GetOptions(out uint options);
    void SetDefaultFolder(IShellItem folder);
    void SetFolder(IShellItem folder);
    void GetFolder(out IShellItem folder);
    void GetCurrentSelection(out IShellItem item);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void GetResult(out IShellItem item);
  }

  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IShellItem {
    void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, out IntPtr result);
    void GetParent(out IShellItem parent);
    void GetDisplayName(uint kind, out IntPtr name);
    void GetAttributes(uint mask, out uint attributes);
    void Compare(IShellItem other, uint hint, out int order);
  }

  [ComImport, Guid("00000114-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IOleWindow {
    [PreserveSig] int GetWindow(out IntPtr window);
    void ContextSensitiveHelp([MarshalAs(UnmanagedType.Bool)] bool enterMode);
  }

  [DllImport("user32.dll")]
  private static extern bool SetForegroundWindow(IntPtr window);

  [DllImport("user32.dll")]
  private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);

  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr window);

  private delegate void TimerProc(IntPtr window, uint message, UIntPtr timer, uint time);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern UIntPtr SetTimer(IntPtr window, UIntPtr timer, uint interval, TimerProc callback);

  [DllImport("user32.dll")]
  private static extern bool KillTimer(IntPtr window, UIntPtr timer);

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  private static extern void SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IShellItem item);

  [STAThread]
  private static int Main() {
    IFileDialog dialog = null;
    IShellItem initial = null;
    IShellItem selected = null;
    IntPtr path = IntPtr.Zero;
    UIntPtr foregroundTimer = UIntPtr.Zero;
    TimerProc raisePicker = delegate(IntPtr owner, uint message, UIntPtr timer, uint time) {
      // Run on the dialog's STA message loop AFTER its window becomes visible.
      // Folder-change events fire too early, before Show finishes its window setup.
      try {
        IntPtr window;
        if (((IOleWindow)dialog).GetWindow(out window) < 0 || !IsWindowVisible(window)) return;
        if (!SetWindowPos(window, new IntPtr(-1), 0, 0, 0, 0, 0x43)) return;
        SetForegroundWindow(window);
        KillTimer(IntPtr.Zero, timer); // Raise once, rather than repeatedly stealing focus.
      } catch (COMException) { /* The window may not be initialized yet. */ }
    };
    try {
      dialog = (IFileDialog)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")));
      uint options;
      dialog.GetOptions(out options);
      dialog.SetOptions(options | 0x20 | 0x40 | 0x800 | 0x8); // folders, filesystem, existing path, no chdir
      dialog.SetTitle("选择 Agent 工作目录");
      dialog.SetOkButtonLabel("选择此文件夹");
      string initialPath = Environment.GetEnvironmentVariable("SWE_AGENT_PICKER_INITIAL");
      if (!String.IsNullOrEmpty(initialPath)) {
        Guid iid = typeof(IShellItem).GUID;
        SHCreateItemFromParsingName(initialPath, IntPtr.Zero, ref iid, out initial);
        dialog.SetFolder(initial);
      }
      foregroundTimer = SetTimer(IntPtr.Zero, UIntPtr.Zero, 100, raisePicker);
      if (foregroundTimer == UIntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      int result = dialog.Show(IntPtr.Zero);
      if (result == unchecked((int)0x800704C7)) return 0; // User cancelled.
      Marshal.ThrowExceptionForHR(result);
      dialog.GetResult(out selected);
      selected.GetDisplayName(0x80058000, out path); // SIGDN_FILESYSPATH
      using (var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false))) {
        output.Write(Marshal.PtrToStringUni(path));
      }
      return 0;
    } catch (Exception error) {
      using (var output = new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false))) {
        output.WriteLine(error.Message);
      }
      return 1;
    } finally {
      if (foregroundTimer != UIntPtr.Zero) KillTimer(IntPtr.Zero, foregroundTimer);
      GC.KeepAlive(raisePicker);
      if (path != IntPtr.Zero) Marshal.FreeCoTaskMem(path);
      if (selected != null) Marshal.FinalReleaseComObject(selected);
      if (initial != null) Marshal.FinalReleaseComObject(initial);
      if (dialog != null) Marshal.FinalReleaseComObject(dialog);
    }
  }
}
`;
