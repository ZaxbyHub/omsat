class RecordingProcessor extends AudioWorkletProcessor {
  static readonly MAX_SIZE = 160000;
  private ringBuffer: Float32Array;
  private readIndex = 0;
  private writeIndex = 0;

  constructor() {
    super();
    this.ringBuffer = new Float32Array(RecordingProcessor.MAX_SIZE);
    
    this.port.onmessage = (event) => {
      const { type, data } = event.data;
      
      switch (type) {
        case 'audio':
          this.handleAudio(data);
          break;
        case 'request':
          this.handleRequest();
          break;
      }
    };
  }

  private handleAudio(data: Float32Array) {
    // Validate that incoming data is Float32Array
    if (!(data instanceof Float32Array)) {
      console.warn('Invalid data type received in handleAudio');
      return;
    }
    
    // Add new samples to the ring buffer
    if (data.length > 0) {
      for (let i = 0; i < data.length; i++) {
        const sample = data[i];
        
        // Write the sample at current writeIndex
        this.ringBuffer[this.writeIndex] = sample;
        
        // Advance writeIndex with modulo
        this.writeIndex = (this.writeIndex + 1) % RecordingProcessor.MAX_SIZE;
        
        // Check if buffer is full - if so, advance readIndex to make room
        if (this.writeIndex === this.readIndex) {
          this.readIndex = (this.readIndex + 1) % RecordingProcessor.MAX_SIZE;
        }
      }
    }
  }

  private handleRequest() {
    // Calculate available samples
    const available = (this.writeIndex >= this.readIndex) 
      ? this.writeIndex - this.readIndex 
      : RecordingProcessor.MAX_SIZE - this.readIndex + this.writeIndex;
    
    // Send the buffered audio data to the main thread
    const buffer = new Float32Array(available);
    
    if (available > 0) {
      if (this.writeIndex >= this.readIndex) {
        // No wraparound needed
        buffer.set(this.ringBuffer.subarray(this.readIndex, this.writeIndex));
      } else {
        // Wraparound needed - copy in two parts
        const firstPartSize = RecordingProcessor.MAX_SIZE - this.readIndex;
        const secondPartSize = this.writeIndex;
        
        buffer.set(this.ringBuffer.subarray(this.readIndex), 0);
        buffer.set(this.ringBuffer.subarray(0, this.writeIndex), firstPartSize);
      }
      
      // Advance readIndex to indicate samples have been read
      this.readIndex = this.writeIndex;
    }
    
    this.port.postMessage({
      type: 'buffer',
      data: buffer
    });
  }
}

registerProcessor('recording-processor', RecordingProcessor);