/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Tells ZenEnginePrint when the PDF viewer can print (Ctrl+P does nothing
 * useful there before all pages are known). */
export class ZenEnginePrintChild extends JSWindowActorChild {
  async receiveMessage({ name }) {
    if (name !== "ZenEnginePrint:Ready") {
      return undefined;
    }
    let win = this.contentWindow;
    for (let i = 0; i < 600 && !this.didLeave; i++) {
      let app = win.wrappedJSObject?.PDFViewerApplication;
      if (app?.pdfDocument && app.pdfViewer?.pageViewsReady) {
        return true;
      }
      await new Promise(resolve => win.setTimeout(resolve, 50));
    }
    return false;
  }

  didDestroy() {
    this.didLeave = true;
  }
}
