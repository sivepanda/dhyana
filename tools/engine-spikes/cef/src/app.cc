#include "app.h"

#include "spike.h"

void SpikeApp::OnBeforeCommandLineProcessing(
    const CefString& process_type, CefRefPtr<CefCommandLine> command_line) {
  if (!process_type.empty()) return;
  // Log what the browser process is started with (ozone platform etc.).
  Log("browser command line: %s",
      command_line->GetCommandLineString().ToString().c_str());
}

void SpikeApp::OnContextInitialized() {
  Log("CEF context initialized");
}

void SpikeApp::OnScheduleMessagePumpWork(int64_t delay_ms) {
  pump::OnScheduleWork(delay_ms);
}
