# USB, Bluetooth, HID and serial devices in Blink tabs (Linux)

Sites in a Blink tab can use WebUSB, WebHID, Web Serial and Web Bluetooth.
When a site asks for a device, Dhyana shows a list next to the address bar.
The site gets nothing until you pick a device, and then only that one. Closing
the list or switching tabs refuses the request. Gecko tabs don't have these
APIs.

A device that you can pick but that then fails to open usually means your Linux
user may not access it. Dhyana can't change that; the system has to allow it.

## USB (WebUSB)

Your user needs write access to the device node under `/dev/bus/usb`. Find the
vendor id with `lsusb` (the first half of `ID 2341:0043`), then create
`/etc/udev/rules.d/70-webusb.rules`:

```
SUBSYSTEM=="usb", ATTR{idVendor}=="2341", TAG+="uaccess"
```

Reload the rules and plug the device in again:

```bash
sudo udevadm control --reload-rules
```

If a kernel driver has claimed the interface (a serial adapter, for example),
WebUSB may not be able to open it. Use Web Serial for those.

## HID (WebHID)

Same idea, for `/dev/hidraw*`, in the same kind of rules file:

```
KERNEL=="hidraw*", ATTRS{idVendor}=="046d", TAG+="uaccess"
```

Keyboards, mice and security keys are blocked by Chromium on purpose.

## Serial ports (Web Serial)

Ports such as `/dev/ttyUSB0` and `/dev/ttyACM0` belong to a group: `dialout` on
Debian, Ubuntu and Fedora, `uucp` on Arch. `ls -l /dev/ttyUSB0` shows which.
Add yourself to it, then log out and in again:

```bash
sudo usermod -aG dialout "$USER"
```

## Bluetooth (Web Bluetooth)

Needs BlueZ running and the adapter switched on:

```bash
systemctl status bluetooth
```

Web Bluetooth only sees Bluetooth Low Energy devices, so headphones and other
classic devices don't appear.

## Flatpak

A Flatpak build also needs `--device=all` for USB, HID and serial devices, and
access to `org.bluez` on the system bus for Bluetooth.
