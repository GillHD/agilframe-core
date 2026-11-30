package builder

import (
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/go-gst/go-gst/gst"
	"github.com/livekit/egress/pkg/errors"
	"github.com/livekit/protocol/logger"
)

type hardwareH264Encoder struct {
	element, gop, rate, preset string
}

var hardwareH264Encoders = []hardwareH264Encoder{
	// GStreamer 1.24 exposes the modern NVENC implementation under the CUDA name.
	{element: "nvcudah264enc", gop: "gop-size", rate: "rate-control", preset: "p4"},
	{element: "nvh264enc", gop: "gop-size", rate: "rc-mode"},
	{element: "qsvh264enc", gop: "gop-size", rate: "rate-control"},
	{element: "vah264enc", gop: "key-int-max", rate: "rate-control"},
	{element: "vah264lpenc", gop: "key-int-max", rate: "rate-control"},
}

func (b *VideoBin) setH264Encoder(element string) {
	b.conf.Info.Details = "agilframe:h264-encoder=" + element
	logger.Infow("H.264 video encoder selected", "encoder", element)
}

func (b *VideoBin) tryHardwareH264() (bool, error) {
	mode := os.Getenv("EGRESS_H264_ACCELERATION")
	switch mode {
	case "software":
		return false, nil
	case "", "prefer", "require":
	default:
		return false, fmt.Errorf("invalid EGRESS_H264_ACCELERATION %q", mode)
	}

	gop := int(b.conf.KeyFrameInterval * float64(b.conf.Framerate))
	if gop < 1 {
		gop = int(b.conf.Framerate * 2)
	}
	outputCaps := "video/x-h264,profile=" + string(b.conf.VideoProfile)
	inputCaps := fmt.Sprintf("video/x-raw,format=NV12,width=%d,height=%d,framerate=%d/1",
		b.conf.Width, b.conf.Height, b.conf.Framerate)
	for _, backend := range hardwareH264Encoders {
		encoder, err := gst.NewElement(backend.element)
		if err != nil {
			continue
		}
		properties := [][2]string{
			{"bitrate", fmt.Sprint(b.conf.VideoBitrate)},
			{backend.gop, fmt.Sprint(gop)},
			{backend.rate, "cbr"},
		}
		if backend.preset != "" {
			properties = append(properties, [2]string{"preset", backend.preset})
		}
		if err := probeH264(backend.element, inputCaps, outputCaps, properties); err != nil {
			logger.Warnw("Hardware H.264 encode probe failed", err, "encoder", backend.element)
			continue
		}
		convert, err := gst.NewElement("videoconvert")
		if err != nil {
			return false, errors.ErrGstPipelineError(err)
		}
		raw, err := gst.NewElement("capsfilter")
		if err != nil {
			return false, errors.ErrGstPipelineError(err)
		}
		raw.SetArg("caps", inputCaps)
		for _, property := range properties {
			encoder.SetArg(property[0], property[1])
		}
		encoded, err := gst.NewElement("capsfilter")
		if err != nil {
			return false, errors.ErrGstPipelineError(err)
		}
		encoded.SetArg("caps", outputCaps)
		if err := b.bin.AddElements(convert, raw, encoder, encoded); err != nil {
			return false, errors.ErrGstPipelineError(err)
		}
		b.setH264Encoder(backend.element)
		return true, nil
	}
	if mode == "require" {
		return false, errors.ErrNotSupported("hardware H.264 at the requested profile")
	}
	return false, nil
}

func probeH264(element, inputCaps, outputCaps string, properties [][2]string) error {
	args := []string{"videotestsrc", "num-buffers=12", "!", inputCaps, "!", element}
	for _, property := range properties {
		args = append(args, property[0]+"="+property[1])
	}
	args = append(args, "!", outputCaps, "!", "h264parse", "!", "fakesink", "sync=false")
	probe, err := gst.NewPipelineFromString(strings.Join(args, " "))
	if err != nil {
		return err
	}
	defer probe.SetState(gst.StateNull)
	if err = probe.SetState(gst.StatePlaying); err != nil {
		return err
	}
	result := probe.GetPipelineBus().TimedPopFiltered(gst.ClockTime(6*time.Second), gst.MessageEOS|gst.MessageError)
	if result == nil {
		return fmt.Errorf("encoder probe timed out")
	}
	if result.Type() == gst.MessageError {
		return result.ParseError()
	}
	return nil
}
