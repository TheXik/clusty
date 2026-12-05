# Pajama iOS + watchOS. The .xcodeproj is generated, never committed.
# SwiftTerm is pinned exactly (project.yml) and ships a build-tool plugin. Plugin validation stays on:
# open Pajama.xcodeproj in Xcode once and choose "Trust & Enable" for SwiftTermBuildInfoPlugin.
XCODEGEN ?= $(shell command -v xcodegen || echo /opt/homebrew/bin/xcodegen)

.PHONY: project open build build-watch sim clean

project:
	$(XCODEGEN) generate --spec project.yml

open: project
	open Pajama.xcodeproj

# Device build without signing (works before simulator runtimes exist).
build: project
	xcodebuild -project Pajama.xcodeproj -scheme Pajama -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build

build-watch: project
	xcodebuild -project Pajama.xcodeproj -scheme PajamaWatch -destination 'generic/platform=watchOS' CODE_SIGNING_ALLOWED=NO build

# Simulator build into ./build (used for screenshots with the -mock launch argument).
sim: project
	xcodebuild -project Pajama.xcodeproj -scheme Pajama -destination 'generic/platform=iOS Simulator' -derivedDataPath build CODE_SIGNING_ALLOWED=NO build

clean:
	rm -rf Pajama.xcodeproj build
