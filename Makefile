WIDGET := CaffeinateCTLW.widget
ZIP    := $(WIDGET).zip
FILES  := index.jsx config.json widget.json LICENSE screenshot.png

# Fixed timestamp for every entry, so repeated builds of the same sources
# produce a byte-identical archive and the published checksum stays valid.
STAMP  := 202601010000.00

.PHONY: package verify checksum clean

package:
	rm -rf build $(ZIP)
	mkdir -p build/$(WIDGET)
	cp $(FILES) build/$(WIDGET)/
	TZ=UTC touch -t $(STAMP) build/$(WIDGET) build/$(WIDGET)/*
	cd build && TZ=UTC zip -X ../$(ZIP) $(WIDGET)/ $(addprefix $(WIDGET)/,$(sort $(FILES)))
	rm -rf build
	shasum -a 256 $(ZIP)

checksum:
	shasum -a 256 $(ZIP)

verify:
	unzip -l $(ZIP)
	shasum -a 256 $(ZIP)

clean:
	rm -rf build $(ZIP)
