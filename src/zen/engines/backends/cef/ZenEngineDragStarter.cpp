/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "ZenEngineDragStarter.h"

#include "mozilla/PresShell.h"
#include "mozilla/TouchEvents.h"
#include "mozilla/dom/DataTransfer.h"
#include "mozilla/dom/DocumentInlines.h"
#include "mozilla/dom/DragEvent.h"
#include "mozilla/dom/Element.h"
#include "mozilla/dom/MouseEventBinding.h"
#include "nsIArray.h"
#include "nsIDragService.h"
#include "nsIDragSession.h"
#include "nsIFrame.h"
#include "nsIPrincipal.h"
#include "nsIWidget.h"
#include "nsPresContext.h"
#include "nsServiceManagerUtils.h"

using namespace mozilla;
using namespace mozilla::dom;

namespace zen {

NS_IMPL_ISUPPORTS(ZenEngineDragStarter, nsIZenEngineDragStarter)

// The parts of EventStateManager::GenerateDragGesture and DoDefaultDragStart
// that follow the dragstart event.
NS_IMETHODIMP
ZenEngineDragStarter::StartDrag(Element* aSource, nsIPrincipal* aPrincipal,
                                DataTransfer* aData, uint32_t aActions,
                                Element* aImage, int32_t aImageX,
                                int32_t aImageY, float aX, float aY) {
  NS_ENSURE_ARG(aSource);
  NS_ENSURE_ARG(aPrincipal);
  NS_ENSURE_ARG(aData);
  RefPtr<Element> source = aSource;
  RefPtr<Element> image = aImage;
  nsIFrame* frame = source->GetPrimaryFrame(FlushType::Layout);
  RefPtr<nsPresContext> presContext = source->OwnerDoc()->GetPresContext();
  NS_ENSURE_TRUE(frame && presContext, NS_ERROR_NOT_AVAILABLE);
  nsCOMPtr<nsIWidget> widget = presContext->GetRootWidget();
  nsCOMPtr<nsIDragService> service =
      do_GetService("@mozilla.org/widget/dragservice;1");
  NS_ENSURE_TRUE(widget && service, NS_ERROR_NOT_AVAILABLE);
  if (nsCOMPtr<nsIDragSession> running = service->GetCurrentSession(widget)) {
    return NS_ERROR_NOT_AVAILABLE;
  }

  nsCOMPtr<nsIArray> items = aData->GetTransferables(source);
  NS_ENSURE_TRUE(items, NS_ERROR_INVALID_ARG);
  // The session keeps its own copy, as for any drag.
  RefPtr<DataTransfer> data;
  nsresult rv =
      aData->Clone(source, eDrop, false, false, getter_AddRefs(data));
  NS_ENSURE_SUCCESS(rv, rv);

  WidgetDragEvent widgetEvent(true, eDragStart, widget);
  widgetEvent.mRefPoint = LayoutDeviceIntPoint::Round(
      CSSPoint(aX, aY) * presContext->CSSToDevPixelScale());
  widgetEvent.mButtons = MouseButtonsFlag::ePrimaryFlag;
  widgetEvent.mInputSource = MouseEvent_Binding::MOZ_SOURCE_MOUSE;
  RefPtr<DragEvent> event =
      NS_NewDOMDragEvent(source, presContext, &widgetEvent);

  PresShell::ClearMouseCapture();
  return service->InvokeDragSessionWithImage(
      source, aPrincipal, nullptr, nullptr, items, aActions, image, aImageX,
      aImageY, event, data);
}

}  // namespace zen
